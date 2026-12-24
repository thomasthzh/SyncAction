import {
  createPostgresNotificationListener,
  type Database,
  type PostgresNotificationListener,
} from "@syncaction/database";
import { sql, type Kysely, type Transaction } from "kysely";

export const IDENTITY_REVOCATION_NOTIFY_CHANNEL = "identity_revocation_events";
const MAX_PROCESSED_EVENT_IDS = 10_000;
const OUTBOX_DRAIN_BATCH_SIZE = 100;

export type IdentityRevocationEvent =
  | {
      readonly eventId: string;
      readonly type: "USER_REVOKED";
      readonly userId: string;
      readonly authorizationVersion: number;
      readonly occurredAt: string;
    }
  | {
      readonly eventId: string;
      readonly type: "USER_SESSIONS_REVOKED";
      readonly userId: string;
      readonly authorizationVersion: number;
      readonly occurredAt: string;
      readonly deviceId?: string;
      readonly sessionId?: string;
      readonly tokenFamilyId?: string;
      readonly tokenFamilyIds?: readonly string[];
    };

export interface IdentityRevocationEventSink {
  publishInTransaction?(
    transaction: Transaction<Database>,
    event: IdentityRevocationEvent,
  ): Promise<void>;
  publish(event: IdentityRevocationEvent): Promise<void> | void;
}

export interface IdentityRevocationEventSource {
  subscribe(subscriber: (event: IdentityRevocationEvent) => void): () => void;
}

function defaultSubscriberErrorHandler(cause: unknown): void {
  console.error("[identity-revocation] subscriber error", cause);
}

export class IdentityRevocationEventBus
  implements IdentityRevocationEventSink, IdentityRevocationEventSource
{
  readonly #subscribers = new Set<(event: IdentityRevocationEvent) => void>();
  readonly #onSubscriberError: (cause: unknown) => void;

  public constructor(
    options: {
      onSubscriberError?: (cause: unknown) => void;
    } = {},
  ) {
    this.#onSubscriberError = options.onSubscriberError ?? defaultSubscriberErrorHandler;
  }

  public subscribe(subscriber: (event: IdentityRevocationEvent) => void): () => void {
    this.#subscribers.add(subscriber);
    return () => {
      this.#subscribers.delete(subscriber);
    };
  }

  public publish(event: IdentityRevocationEvent): void {
    for (const subscriber of [...this.#subscribers]) {
      try {
        subscriber(structuredClone(event));
      } catch (cause) {
        try {
          this.#onSubscriberError(cause);
        } catch (handlerCause) {
          console.error("[identity-revocation] error handler failed", handlerCause);
        }
      }
    }
  }
}

export interface PostgresIdentityRevocationPublisherOptions {
  localBus?: IdentityRevocationEventSink;
}

export class PostgresIdentityRevocationPublisher implements IdentityRevocationEventSink {
  readonly #localBus: IdentityRevocationEventSink | undefined;

  public constructor(options: PostgresIdentityRevocationPublisherOptions = {}) {
    this.#localBus = options.localBus;
  }

  public async publishInTransaction(
    transaction: Transaction<Database>,
    event: IdentityRevocationEvent,
  ): Promise<void> {
    const tokenFamilyIds =
      event.type === "USER_SESSIONS_REVOKED" && event.tokenFamilyIds !== undefined
        ? [...event.tokenFamilyIds]
        : [];
    const inserted = await transaction
      .insertInto("identityRevocationOutbox")
      .values({
        eventId: event.eventId,
        eventType: event.type,
        userId: event.userId,
        deviceId: event.type === "USER_SESSIONS_REVOKED" ? (event.deviceId ?? null) : null,
        sessionId: event.type === "USER_SESSIONS_REVOKED" ? (event.sessionId ?? null) : null,
        tokenFamilyId:
          event.type === "USER_SESSIONS_REVOKED" ? (event.tokenFamilyId ?? null) : null,
        tokenFamilyIds: JSON.stringify(tokenFamilyIds),
        authorizationVersion: event.authorizationVersion,
        occurredAt: event.occurredAt,
      })
      .returning(["id"])
      .executeTakeFirstOrThrow();

    const payload = JSON.stringify({ id: inserted.id });
    await sql`select pg_notify(${IDENTITY_REVOCATION_NOTIFY_CHANNEL}, ${payload})`.execute(
      transaction,
    );
  }

  public async publish(event: IdentityRevocationEvent): Promise<void> {
    await this.#localBus?.publish(event);
  }
}

export interface PostgresIdentityRevocationRelayOptions {
  db: Kysely<Database>;
  connectionString: string;
  pollIntervalMs?: number;
  reconnectDelayMs?: number;
  onError?: (cause: unknown) => void;
  onSubscriberError?: (cause: unknown) => void;
}

export class PostgresIdentityRevocationRelay implements IdentityRevocationEventSource {
  readonly #db: Kysely<Database>;
  readonly #connectionString: string;
  readonly #pollIntervalMs: number;
  readonly #reconnectDelayMs: number;
  readonly #onError: (cause: unknown) => void;
  readonly #bus: IdentityRevocationEventBus;
  readonly #processedEventIds = new Set<string>();
  #listener: PostgresNotificationListener | undefined;
  #pollTimer: ReturnType<typeof setInterval> | undefined;
  #lastSeenId = 0;
  #drainTail: Promise<void> = Promise.resolve();
  #started = false;
  #closed = false;

  public constructor(options: PostgresIdentityRevocationRelayOptions) {
    this.#db = options.db;
    this.#connectionString = options.connectionString;
    this.#pollIntervalMs = options.pollIntervalMs ?? 5_000;
    this.#reconnectDelayMs = options.reconnectDelayMs ?? 1_000;
    this.#onError =
      options.onError ??
      ((cause: unknown) => {
        console.error("[identity-revocation-relay] error", cause);
      });
    this.#bus = new IdentityRevocationEventBus({
      ...(options.onSubscriberError === undefined
        ? {}
        : { onSubscriberError: options.onSubscriberError }),
    });
  }

  public subscribe(subscriber: (event: IdentityRevocationEvent) => void): () => void {
    return this.#bus.subscribe(subscriber);
  }

  public async start(): Promise<void> {
    if (this.#closed) {
      throw new Error("PostgresIdentityRevocationRelay has already been closed");
    }
    if (this.#started) {
      return;
    }
    this.#started = true;
    try {
      const latest = await this.#db
        .selectFrom("identityRevocationOutbox")
        .select(({ fn }) => fn.max("id").as("maxId"))
        .executeTakeFirst();
      this.#lastSeenId = latest?.maxId ?? 0;

      const listener = createPostgresNotificationListener({
        connectionString: this.#connectionString,
        channel: IDENTITY_REVOCATION_NOTIFY_CHANNEL,
        reconnectDelayMs: this.#reconnectDelayMs,
        onNotification: () => {
          void this.drainOutbox();
        },
        onReconnect: () => {
          void this.drainOutbox();
        },
        onError: this.#onError,
      });
      await listener.start();
      if (this.#closed) {
        await listener.close();
        return;
      }
      this.#listener = listener;
      this.#pollTimer = setInterval(() => {
        void this.drainOutbox();
      }, this.#pollIntervalMs);
      this.#pollTimer.unref();
    } catch (cause) {
      this.#started = false;
      throw cause;
    }
  }

  public drainOutbox(): Promise<void> {
    if (this.#closed) {
      return Promise.resolve();
    }
    const run = async (): Promise<void> => {
      if (this.#closed) {
        return;
      }
      try {
        while (!this.#closed) {
          const rows = await this.#db
            .selectFrom("identityRevocationOutbox")
            .selectAll()
            .where("id", ">", this.#lastSeenId)
            .orderBy("id", "asc")
            .limit(OUTBOX_DRAIN_BATCH_SIZE)
            .execute();
          if (rows.length === 0) {
            return;
          }
          for (const row of rows) {
            if (this.#closed) {
              return;
            }
            this.#lastSeenId = row.id;
            if (this.#processedEventIds.has(row.eventId)) {
              continue;
            }
            this.#rememberEventId(row.eventId);
            const event = this.#rowToEvent(row);
            this.#bus.publish(event);
          }
          if (rows.length < OUTBOX_DRAIN_BATCH_SIZE) {
            return;
          }
        }
      } catch (cause) {
        this.#onError(cause);
      }
    };
    this.#drainTail = this.#drainTail.then(run, run);
    return this.#drainTail;
  }

  public async close(): Promise<void> {
    this.#closed = true;
    if (this.#pollTimer !== undefined) {
      clearInterval(this.#pollTimer);
      this.#pollTimer = undefined;
    }
    const listener = this.#listener;
    this.#listener = undefined;
    if (listener !== undefined) {
      await listener.close();
    }
    await this.#drainTail;
  }

  #rememberEventId(eventId: string): void {
    this.#processedEventIds.add(eventId);
    if (this.#processedEventIds.size > MAX_PROCESSED_EVENT_IDS) {
      const oldest = this.#processedEventIds.values().next().value;
      if (oldest !== undefined) {
        this.#processedEventIds.delete(oldest);
      }
    }
  }

  #rowToEvent(row: {
    eventId: string;
    eventType: "USER_REVOKED" | "USER_SESSIONS_REVOKED";
    userId: string;
    deviceId: string | null;
    sessionId: string | null;
    tokenFamilyId: string | null;
    tokenFamilyIds: string[];
    authorizationVersion: number;
    occurredAt: Date;
  }): IdentityRevocationEvent {
    const occurredAt =
      row.occurredAt instanceof Date ? row.occurredAt.toISOString() : String(row.occurredAt);
    if (row.eventType === "USER_REVOKED") {
      return {
        eventId: row.eventId,
        type: "USER_REVOKED",
        userId: row.userId,
        authorizationVersion: row.authorizationVersion,
        occurredAt,
      };
    }
    const tokenFamilyIds = Array.isArray(row.tokenFamilyIds)
      ? row.tokenFamilyIds.filter((item): item is string => typeof item === "string")
      : [];
    return {
      eventId: row.eventId,
      type: "USER_SESSIONS_REVOKED",
      userId: row.userId,
      authorizationVersion: row.authorizationVersion,
      occurredAt,
      ...(row.deviceId === null ? {} : { deviceId: row.deviceId }),
      ...(row.sessionId === null ? {} : { sessionId: row.sessionId }),
      ...(row.tokenFamilyId === null ? {} : { tokenFamilyId: row.tokenFamilyId }),
      ...(tokenFamilyIds.length === 0 ? {} : { tokenFamilyIds }),
    };
  }
}
