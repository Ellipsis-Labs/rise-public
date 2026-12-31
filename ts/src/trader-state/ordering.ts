/**
 * Sequence ordering and gap recovery for one trader's state stream, with no
 * I/O, timers or store access.
 *
 * Every snapshot is the whole trader at one cursor, so it is accepted or
 * rejected as a unit; a subaccount it omits is closed.
 */

/** Position of a message in the chain: `(slot, slotIndex)`. */
export interface TraderStateCursor {
  slot: bigint;
  slotIndex?: number;
}

/** The fields ordering reads from a subaccount delta. */
export interface OrderedSubaccountDelta {
  subaccountIndex: number;
  sequence: number;
}

/**
 * One subaccount delta to apply. `historyOnly` merges its trade and order
 * history without touching replaceable state, which a newer snapshot already
 * covers or which is not yet in sequence.
 */
export interface SubaccountDeltaApplication<D extends OrderedSubaccountDelta> {
  delta: D;
  historyOnly: boolean;
  cursor: TraderStateCursor;
}

export interface LiveDeltaResult<D extends OrderedSubaccountDelta> {
  applications: readonly SubaccountDeltaApplication<D>[];
  /** Every state change was buffered behind a gap or came before the baseline. */
  withheld: boolean;
  /** The message's state is covered by a newer snapshot or not yet proven. */
  messageIsStale: boolean;
  /** A gap buffered too many deltas; resubscribe for a new baseline. */
  overflowed: boolean;
}

const MAX_PENDING_DELTAS_PER_SUBACCOUNT = 64;

/** Sign of `a - b`. The server always sends `slotIndex`; missing counts as 0. */
export const compareCursors = (
  a: TraderStateCursor,
  b: TraderStateCursor
): number =>
  a.slot !== b.slot
    ? a.slot > b.slot
      ? 1
      : -1
    : Math.sign((a.slotIndex ?? 0) - (b.slotIndex ?? 0));

const maxCursor = (
  current: TraderStateCursor | null,
  candidate: TraderStateCursor
): TraderStateCursor =>
  current === null || compareCursors(candidate, current) > 0
    ? candidate
    : current;

const isAfter = (a: TraderStateCursor, b: TraderStateCursor | null) =>
  b === null || compareCursors(a, b) > 0;

export class TraderStateOrdering<D extends OrderedSubaccountDelta> {
  /**
   * Highest cursor in replaceable state. Survives reconnects, so a stale REST
   * answer or lagging replica cannot roll state back, even past an empty
   * snapshot.
   */
  private appliedCursor: TraderStateCursor | null = null;
  /** Highest cursor of a withheld delta that state does not yet cover. */
  private recoveryCursor: TraderStateCursor | null = null;
  private awaitingBaseline = true;
  /**
   * The REST snapshot state came from, until a live snapshot replaces it.
   * In-sequence deltas before it only contribute history.
   */
  private fetchFloor: TraderStateCursor | null = null;
  /**
   * Last sequence in state per subaccount on this connection. The server
   * keeps numbering an index after it closes, so entries outlive subaccounts.
   */
  private readonly appliedSeq = new Map<number, number>();
  /** Deltas past a gap, by subaccount and sequence. Never holds an empty map. */
  private readonly pending = new Map<
    number,
    Map<number, { delta: D; cursor: TraderStateCursor }>
  >();

  /** True until the connection's first snapshot is accepted. */
  get awaitingLiveBaseline(): boolean {
    return this.awaitingBaseline;
  }

  hasPendingDeltas(): boolean {
    return this.pending.size > 0;
  }

  isRecovering(): boolean {
    return this.recoveryCursor !== null || this.pending.size > 0;
  }

  /** Forgets the connection's numbering; deltas wait for the next baseline. */
  resetConnection(): void {
    this.awaitingBaseline = true;
    this.appliedSeq.clear();
    this.pending.clear();
  }

  acceptFetchedSnapshot(
    cursor: TraderStateCursor,
    isConnectedAndLive: boolean
  ): boolean {
    const order =
      this.appliedCursor === null
        ? 1
        : compareCursors(cursor, this.appliedCursor);
    if (
      order < 0 ||
      (order === 0 && isConnectedAndLive && this.recoveryCursor === null)
    ) {
      return false;
    }
    this.appliedCursor = maxCursor(this.appliedCursor, cursor);
    this.fetchFloor = maxCursor(this.fetchFloor, cursor);
    this.resolveRecovery();
    return true;
  }

  /**
   * Returns `null` to drop the snapshot (a dropped baseline keeps waiting),
   * or the buffered deltas it put back in sequence, to apply after it.
   */
  acceptLiveSnapshot(
    cursor: TraderStateCursor,
    subaccounts: readonly OrderedSubaccountDelta[]
  ): { drained: readonly SubaccountDeltaApplication<D>[] } | null {
    const regressesSequence =
      !this.awaitingBaseline &&
      subaccounts.some(
        ({ subaccountIndex, sequence }) =>
          sequence < (this.appliedSeq.get(subaccountIndex) ?? 0)
      );
    if (
      regressesSequence ||
      (this.appliedCursor !== null && isAfter(this.appliedCursor, cursor))
    ) {
      return null;
    }

    this.awaitingBaseline = false;
    this.fetchFloor = null;
    this.appliedCursor = maxCursor(this.appliedCursor, cursor);
    for (const { subaccountIndex, sequence } of subaccounts) {
      this.appliedSeq.set(subaccountIndex, sequence);
    }
    const drained: SubaccountDeltaApplication<D>[] = [];
    for (const [subaccountIndex, pending] of Array.from(this.pending)) {
      // The snapshot covers buffered deltas at or before its cursor, also for
      // subaccounts it omits as closed.
      let applied = this.appliedSeq.get(subaccountIndex) ?? 0;
      for (const [sequence, entry] of pending) {
        if (!isAfter(entry.cursor, cursor)) {
          applied = Math.max(applied, sequence);
        }
      }
      this.appliedSeq.set(subaccountIndex, applied);
      this.drain(subaccountIndex, drained);
    }
    this.resolveRecovery();
    return { drained };
  }

  /**
   * Applies in-sequence deltas, buffers deltas past a gap, and returns
   * already-applied ones as history only.
   */
  acceptLiveDelta(
    cursor: TraderStateCursor,
    deltas: readonly D[]
  ): LiveDeltaResult<D> {
    if (this.awaitingBaseline) {
      // Nothing proves it follows applied state, and it may come from a
      // dropped socket's queue. The baseline includes its state.
      return {
        applications: deltas.map((delta) => ({
          delta,
          historyOnly: true,
          cursor,
        })),
        withheld: true,
        messageIsStale: true,
        overflowed: false,
      };
    }

    const applications: SubaccountDeltaApplication<D>[] = [];
    let bufferedAny = false;
    let overflowed = false;
    for (const delta of deltas) {
      const { subaccountIndex, sequence } = delta;
      // A connection numbers each index from 1.
      const applied = this.appliedSeq.get(subaccountIndex) ?? 0;
      if (sequence > applied + 1) {
        let pending = this.pending.get(subaccountIndex);
        if (!pending) {
          pending = new Map();
          this.pending.set(subaccountIndex, pending);
        }
        pending.set(sequence, { delta, cursor });
        this.recoveryCursor = maxCursor(this.recoveryCursor, cursor);
        bufferedAny = true;
        overflowed ||= pending.size > MAX_PENDING_DELTAS_PER_SUBACCOUNT;
      }
      if (sequence !== applied + 1) {
        // Already applied, or waiting for a missing sequence. History is final.
        applications.push({ delta, historyOnly: true, cursor });
        continue;
      }
      this.appliedSeq.set(subaccountIndex, sequence);
      applications.push(this.apply(delta, cursor));
      this.drain(subaccountIndex, applications);
    }
    this.resolveRecovery();
    return {
      applications,
      withheld:
        bufferedAny && applications.every(({ historyOnly }) => historyOnly),
      messageIsStale: this.isBeforeFetchFloor(cursor),
      overflowed,
    };
  }

  /** An in-sequence delta changes state unless a REST snapshot covers it. */
  private apply(
    delta: D,
    cursor: TraderStateCursor
  ): SubaccountDeltaApplication<D> {
    const historyOnly = this.isBeforeFetchFloor(cursor);
    if (!historyOnly) {
      this.appliedCursor = maxCursor(this.appliedCursor, cursor);
    }
    return { delta, historyOnly, cursor };
  }

  private isBeforeFetchFloor(cursor: TraderStateCursor): boolean {
    return (
      this.fetchFloor !== null && compareCursors(cursor, this.fetchFloor) < 0
    );
  }

  /**
   * Appends pending deltas that now follow the applied sequence and discards
   * those it already covers.
   */
  private drain(
    subaccountIndex: number,
    out: SubaccountDeltaApplication<D>[]
  ): void {
    const pending = this.pending.get(subaccountIndex);
    if (!pending) return;
    let applied = this.appliedSeq.get(subaccountIndex) ?? 0;
    for (const sequence of Array.from(pending.keys())) {
      if (sequence <= applied) pending.delete(sequence);
    }
    for (
      let next = pending.get(applied + 1);
      next;
      next = pending.get(applied + 1)
    ) {
      applied += 1;
      pending.delete(applied);
      out.push(this.apply(next.delta, next.cursor));
    }
    this.appliedSeq.set(subaccountIndex, applied);
    if (pending.size === 0) this.pending.delete(subaccountIndex);
  }

  /** Clears recovery once no gap is open and state covers its cursor. */
  private resolveRecovery(): void {
    if (
      this.recoveryCursor !== null &&
      this.pending.size === 0 &&
      this.appliedCursor !== null &&
      !isAfter(this.recoveryCursor, this.appliedCursor)
    ) {
      this.recoveryCursor = null;
    }
  }
}
