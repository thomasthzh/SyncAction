import { Client } from "pg";

const CHANNEL_PATTERN = /^[a-z_][a-z0-9_]*$/u;

export interface PostgresNotificationListenerOptions {
  connectionString: string;
  channel: string;
  onNotification: (payload: string) => void;
  onReconnect?: () => void;
  onError?: (cause: unknown) => void;
  reconnectDelayMs?: number;
}

export interface PostgresNotificationListener {
  start(): Promise<void>;
  close(): Promise<void>;
}

export function createPostgresNotificationListener(
  options: PostgresNotificationListenerOptions,
): PostgresNotificationListener {
  if (!CHANNEL_PATTERN.test(options.channel)) {
    throw new Error(`Invalid PostgreSQL LISTEN channel name: ${options.channel}`);
  }
  const reconnectDelayMs = options.reconnectDelayMs ?? 1_000;
  const onError =
    options.onError ??
    ((cause: unknown) => {
      console.error(`[postgres-listener:${options.channel}] error`, cause);
    });
  let client: Client | undefined;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let started = false;

  const detachClient = async (target: Client | undefined): Promise<void> => {
    if (target === undefined) {
      return;
    }
    target.removeAllListeners();
    try {
      await target.end();
    } catch {
      // Ignore errors while tearing down a broken or already-closed listener client.
    }
  };

  const scheduleReconnect = (): void => {
    if (closed || reconnectTimer !== undefined) {
      return;
    }
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      if (closed) {
        return;
      }
      void connect(true).catch((cause: unknown) => {
        onError(cause);
        scheduleReconnect();
      });
    }, reconnectDelayMs);
    reconnectTimer.unref();
  };

  const connect = async (isReconnect: boolean): Promise<void> => {
    const nextClient = new Client({
      connectionString: options.connectionString,
      connectionTimeoutMillis: 5_000,
    });
    nextClient.on("notification", (message) => {
      if (message.channel === options.channel && message.payload !== undefined) {
        try {
          options.onNotification(message.payload);
        } catch (cause) {
          onError(cause);
        }
      }
    });
    const handleDisconnect = (cause?: unknown): void => {
      if (client === nextClient) {
        client = undefined;
      }
      void detachClient(nextClient);
      if (closed) {
        return;
      }
      if (cause !== undefined) {
        onError(cause);
      }
      scheduleReconnect();
    };
    nextClient.on("error", (cause) => {
      handleDisconnect(cause);
    });
    nextClient.on("end", () => {
      handleDisconnect();
    });

    try {
      await nextClient.connect();
      await nextClient.query(`LISTEN ${options.channel}`);
    } catch (cause) {
      await detachClient(nextClient);
      throw cause;
    }

    if (closed) {
      await detachClient(nextClient);
      return;
    }
    client = nextClient;
    if (isReconnect) {
      try {
        options.onReconnect?.();
      } catch (cause) {
        onError(cause);
      }
    }
  };

  return {
    async start(): Promise<void> {
      if (closed) {
        throw new Error("PostgresNotificationListener has already been closed");
      }
      if (started) {
        return;
      }
      started = true;
      try {
        await connect(false);
      } catch (cause) {
        started = false;
        throw cause;
      }
    },

    async close(): Promise<void> {
      closed = true;
      if (reconnectTimer !== undefined) {
        clearTimeout(reconnectTimer);
        reconnectTimer = undefined;
      }
      const active = client;
      client = undefined;
      await detachClient(active);
    },
  };
}
