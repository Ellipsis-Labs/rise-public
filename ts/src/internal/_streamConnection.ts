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
