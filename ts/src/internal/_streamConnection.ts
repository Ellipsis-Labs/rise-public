/**
 * Records which transport connection delivered a stream update, so consumers
 * of one long-lived iterator can tell when the transport replaced its socket
 * and resubscribed. Updates from transports that do not report this have no
 * connection id.
 */
const connectionByUpdate = new WeakMap<object, number>();

export const tagStreamConnection = <T>(update: T, connection: number): T => {
  if (typeof update === "object" && update !== null) {
    connectionByUpdate.set(update, connection);
  }
  return update;
};

export const streamConnectionOf = (update: unknown): number | undefined =>
  typeof update === "object" && update !== null
    ? connectionByUpdate.get(update)
    : undefined;

/**
 * Identifies the connection behind an update from a manager's stream loop:
 * a new iterator (`streamEpoch`) or a transport resubscription on the same
 * iterator both produce a new key.
 */
export const streamConnectionKey = (
  streamEpoch: number,
  update: unknown
): string => `${streamEpoch}:${streamConnectionOf(update) ?? 0}`;

/**
 * The connection a stream's transport is on right now, including one whose
 * frames have not been consumed yet. A consumer that sees the transport drop
 * reads this to reject frames the dropped socket already queued.
 */
const liveConnectionBySource = new WeakMap<object, () => number>();

export const trackLiveStreamConnection = <S extends object>(
  source: S,
  current: () => number
): S => {
  liveConnectionBySource.set(source, current);
  return source;
};

export const liveStreamConnectionOf = (source: unknown): number | undefined =>
  typeof source === "object" && source !== null
    ? liveConnectionBySource.get(source)?.()
    : undefined;
