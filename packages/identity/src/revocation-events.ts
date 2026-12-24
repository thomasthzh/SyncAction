import type { Database } from "@syncaction/database";
import { sql, type Transaction } from "kysely";
import { z } from "zod";

export const SESSION_REVOCATION_PG_CHANNEL = "syncaction_session_revoked";

export type SessionRevocationReason =
  | "LOGOUT"
  | "PASSWORD_CHANGED"
  | "PASSWORD_INITIALIZED"
  | "PASSWORD_RESET"
  | "TOKEN_REPLAYED"
  | "ADMIN_SUSPENDED"
  | "ADMIN_REVOKED"
  | "ADMIN_SESSIONS_REVOKED"
  | "ADMIN_DEVICE_REVOKED";

export interface SessionRevocationEvent {
  readonly userId: string;
  readonly deviceId?: string;
  readonly reason: SessionRevocationReason;
}

const SessionRevocationEventSchema = z.object({
  userId: z.string().uuid(),
  deviceId: z.string().min(1).optional(),
  reason: z.enum([
    "LOGOUT",
    "PASSWORD_CHANGED",
    "PASSWORD_INITIALIZED",
    "PASSWORD_RESET",
    "TOKEN_REPLAYED",
    "ADMIN_SUSPENDED",
    "ADMIN_REVOKED",
    "ADMIN_SESSIONS_REVOKED",
    "ADMIN_DEVICE_REVOKED",
  ]),
});

export function parseSessionRevocationPayload(payload: string): SessionRevocationEvent | null {
  try {
    const parsed: unknown = JSON.parse(payload);
    const result = SessionRevocationEventSchema.safeParse(parsed);
    if (!result.success) {
      return null;
    }
    return {
      userId: result.data.userId,
      ...(result.data.deviceId === undefined ? {} : { deviceId: result.data.deviceId }),
      reason: result.data.reason,
    };
  } catch {
    return null;
  }
}

export async function emitSessionRevocationInTransaction(
  transaction: Transaction<Database>,
  event: SessionRevocationEvent,
): Promise<void> {
  const payload = JSON.stringify({
    userId: event.userId,
    ...(event.deviceId === undefined ? {} : { deviceId: event.deviceId }),
    reason: event.reason,
  });
  await sql`select pg_notify(${SESSION_REVOCATION_PG_CHANNEL}, ${payload})`.execute(transaction);
}

export interface SessionRevocationEventSink {
  publish(event: SessionRevocationEvent): void;
}

export class SessionRevocationEventBus implements SessionRevocationEventSink {
  readonly #subscribers = new Set<(event: SessionRevocationEvent) => void>();
  readonly #onSubscriberError: (cause: unknown) => void;

  public constructor(
    options: {
      onSubscriberError?: (cause: unknown) => void;
    } = {},
  ) {
    this.#onSubscriberError = options.onSubscriberError ?? (() => undefined);
  }

  public subscribe(subscriber: (event: SessionRevocationEvent) => void): () => void {
    this.#subscribers.add(subscriber);
    return () => {
      this.#subscribers.delete(subscriber);
    };
  }

  public publish(event: SessionRevocationEvent): void {
    for (const subscriber of [...this.#subscribers]) {
      try {
        subscriber(structuredClone(event));
      } catch (cause) {
        try {
          this.#onSubscriberError(cause);
        } catch {
          // A diagnostic callback cannot turn an already-committed mutation into a failure.
        }
      }
    }
  }
}

export const NULL_SESSION_REVOCATION_EVENT_SINK: SessionRevocationEventSink = Object.freeze({
  publish: () => undefined,
});
