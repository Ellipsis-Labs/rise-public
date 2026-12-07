import { isUnknownMessageType } from "./messageUtils";
import { createAsyncQueue } from "../../AsyncQueue";
import type { SubscriptionOptions, WsClient } from "@/ws/types";
import type { ZodSchema } from "zod";
import { createSubUnsubMessages } from "./createSubUnsubMessages";
import {
  tagStreamConnection,
  trackLiveStreamConnection,
} from "@/internal/_streamConnection";

let nextUpdateStreamListenerId = 0;

export interface UpdateStreamConfig<
  TRaw,
  TUpdate,
  TParams extends unknown[] = [],
> {
  channel: string;
  messageTypes?: readonly string[];
  schema: ZodSchema<TRaw>;
  buildKey: (...params: TParams) => string;
  buildSubParams: (...params: TParams) => Record<string, unknown>;
  processMessage: (
    message: TRaw,
    params: TParams,
    context: ProcessMessageContext
  ) => TUpdate | TUpdate[] | null | Promise<TUpdate | TUpdate[] | null>;
  errorMode?: "console" | "system";
  schemaErrorMessage?: string;
}

export interface ProcessMessageContext {
  subscriptionKey: string;
  buffer: number;
}

export interface UpdateStreamOptions {
  buffer?: number;
}

export interface TransportAwareAsyncIterable<T> extends AsyncIterable<T> {
  /**
   * Calls `listener` whenever the socket carrying this stream drops. The
   * stream stays open and resumes after the client reconnects. Returns a
   * function that removes the listener.
   */
  onTransportDisconnect?(listener: () => void): () => void;
}

export interface RefreshableAsyncIterable<
  T,
> extends TransportAwareAsyncIterable<T> {
  refresh(): void;
}

export function createUpdateStream<
  TRaw,
  TUpdate,
  TParams extends unknown[] = [],
>(
  ws: WsClient,
  config: UpdateStreamConfig<TRaw, TUpdate, TParams>,
  options?: UpdateStreamOptions
): (...args: [...TParams, AbortSignal?]) => RefreshableAsyncIterable<TUpdate> {
  return (
    ...args: [...TParams, AbortSignal?]
  ): RefreshableAsyncIterable<TUpdate> => {
    const lastArg = args[args.length - 1];
    const signal = lastArg instanceof AbortSignal ? lastArg : undefined;
    const params = (signal ? args.slice(0, -1) : args) as TParams;

    const { buffer = 2048 } = options ?? {};
    const { errorMode = "console" } = config;

    const queue = createAsyncQueue<TUpdate>(buffer, "drop-oldest");
    const routingKey = config.buildKey(...params);
    const listenerKey = `${routingKey}::listener:${nextUpdateStreamListenerId++}`;
    const subParams = config.buildSubParams(...params);

    const { sub, unsub } = createSubUnsubMessages(config.channel, subParams);

    const context: ProcessMessageContext = {
      subscriptionKey: routingKey,
      buffer,
    };

    // Set once the client drops the subscription because the server rejected
    // or ended it. Deliver in-flight messages before closing or failing.
    let droppedByServer = false;
    let subscriptionError: Error | undefined;
    let inFlightMessages = 0;
    // Increments each time the client resubscribes on a new socket. Captured
    // when a frame arrives so updates carry the connection that sent them.
    let connection = 0;
    const endIfDropped = () => {
      if (droppedByServer && inFlightMessages === 0) {
        if (subscriptionError) {
          queue.fail(subscriptionError);
        } else {
          queue.close();
        }
      }
    };
    const disconnectListeners = new Set<() => void>();
    const subscriptionOptions: SubscriptionOptions = {
      routingKey,
      onDisconnect: () => {
        for (const listener of Array.from(disconnectListeners)) {
          try {
            listener();
          } catch {
            // Listener errors must not disrupt websocket processing.
          }
        }
      },
      onError: (error, context) => {
        if (context?.terminal === false) return;
        subscriptionError = Object.assign(new Error(error.error), error);
        droppedByServer = true;
        endIfDropped();
      },
      onClose: () => {
        droppedByServer = true;
        endIfDropped();
      },
      onResubscribe: () => {
        connection += 1;
      },
    };

    const subscribe = () => {
      if (signal?.aborted || droppedByServer) {
        return;
      }
      ws.subscribe(listenerKey, sub, onMessage, subscriptionOptions);
    };

    const refresh = () => {
      if (signal?.aborted || droppedByServer) {
        return;
      }
      // Re-subscribe in place so the server can treat this as a refresh of the
      // existing subscription instead of a fresh unsubscribe/subscribe cycle.
      ws.subscribe(listenerKey, sub, onMessage, subscriptionOptions);
    };

    const onMessage = (raw: unknown) => {
      if (isUnknownMessageType(raw, config.messageTypes)) return;
      const messageConnection = connection;
      inFlightMessages += 1;
      void (async () => {
        try {
          const parsed = config.schema.safeParse(raw);

          if (!parsed.success) {
            if (errorMode === "console") {
              const errorMsg =
                config.schemaErrorMessage ||
                `Failed to parse ${config.channel} message`;

              const serialize = (value: unknown) =>
                JSON.stringify(
                  value,
                  (_key: string, val: unknown) =>
                    typeof val === "bigint" ? val.toString() : val,
                  2
                );

              console.error(
                `${errorMsg}:`,
                parsed.error,
                typeof raw === "string" ? raw : serialize(raw)
              );
            }
            return;
          }

          const result = await config.processMessage(
            parsed.data,
            params,
            context
          );

          if (result === null) {
            return;
          }

          if (Array.isArray(result)) {
            for (const update of result) {
              queue.push(tagStreamConnection(update, messageConnection));
            }
          } else {
            queue.push(tagStreamConnection(result, messageConnection));
          }
        } finally {
          inFlightMessages -= 1;
          endIfDropped();
        }
      })();
    };

    subscribe();

    signal?.addEventListener(
      "abort",
      () => {
        ws.unsubscribe(listenerKey, unsub);
        queue.close();
      },
      { once: true }
    );

    const onTransportDisconnect = (listener: () => void) => {
      disconnectListeners.add(listener);
      return () => {
        disconnectListeners.delete(listener);
      };
    };

    return trackLiveStreamConnection(
      {
        refresh,
        onTransportDisconnect,
        [Symbol.asyncIterator]: () => queue[Symbol.asyncIterator](),
      },
      () => connection
    );
  };
}
