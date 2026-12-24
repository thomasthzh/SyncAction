import { Client } from "pg";

const CHANNEL_NAME_PATTERN = /^[a-z_][a-z0-9_]*$/u;
const INITIAL_RECONNECT_DELAY_MS = 250;
const MAX_RECONNECT_DELAY_MS = 5_000;

export interface DatabaseNotificationListenerOptions {
  connectionString: string;
  channel: string;
  onNotification: (payload: string) => void;
  onError?: (cause: unknown) => void;
}

export interface DatabaseNotificationListener {
  start(): Promise<void>;
  close(): Promise<void>;
}

export function createDatabaseNotificationListener(
  options: DatabaseNotificationListenerOptions,
): DatabaseNotificationListener {
  if (!CHANNEL_NAME_PATTERN.test(options.channel)) {
    throw new Error(`Invalid PostgreSQL notification channel name: ${options.channel}`);
  }
  const onError = options.onError ?? (() => undefined);

  let client: Client | null = null;
  let closed = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS;

  const scheduleReconnect = (): void => {
    if (closed || reconnectTimer !== null) {
      return;
    }
    const delay = reconnectDelayMs;
    reconnectDelayMs = Math.min(MAX_RECONNECT_DELAY_MS, reconnectDelayMs * 2);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (closed) {
        return;
      }
      void connect().catch((cause: unknown) => {
        onError(cause);
        scheduleReconnect();
      });
    }, delay);
    reconnectTimer.unref();
  };

  const connect = async (): Promise<void> => {
    const nextClient = new Client({
      connectionString: options.connectionString,
      connectionTimeoutMillis: 5_000,
    });
    nextClient.on("notification", (message) => {
      if (message.channel === options.channel && typeof message.payload === "string") {
        try {
          options.onNotification(message.payload);
        } catch (cause) {
          onError(cause);
        }
      }
    });
    nextClient.on("error", (cause) => {
      if (client === nextClient) {
        client = null;
      }
      if (!closed) {
        onError(cause);
        void nextClient.end().catch(() => undefined);
        scheduleReconnect();
      }
    });
    nextClient.on("end", () => {
      if (client === nextClient) {
        client = null;
      }
      if (!closed) {
        scheduleReconnect();
      }
    });
    await nextClient.connect();
    if (closed) {
      await nextClient.end().catch(() => undefined);
      return;
    }
    await nextClient.query(`LISTEN ${options.channel}`);
    if (closed) {
      await nextClient.end().catch(() => undefined);
      return;
    }
    client = nextClient;
    reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS;
  };

  return {
    async start(): Promise<void> {
      if (closed || client !== null) {
        return;
      }
      await connect();
    },
    async close(): Promise<void> {
      if (closed) {
        return;
      }
      closed = true;
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      const activeClient = client;
      client = null;
      if (activeClient !== null) {
        await activeClient.end().catch(() => undefined);
      }
    },
  };
}
