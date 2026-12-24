import type { Database } from "@syncaction/database";
import {
  resolveActiveDeviceSession,
  type ActiveDeviceSession,
  type ResolveActiveDeviceSessionOptions,
} from "@syncaction/identity";
import { DeviceIdSchema } from "@syncaction/protocol";
import type { Kysely, Transaction } from "kysely";
import { SyncError } from "./errors.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export type SessionDatabase = Kysely<Database> | Transaction<Database>;

export interface DeviceSessionPrincipal {
  userId: string;
  deviceId: string;
  sessionId: string;
}

export type ActiveDeviceSessionUser = ActiveDeviceSession;

function isUuid(input: unknown): input is string {
  return typeof input === "string" && UUID_PATTERN.test(input);
}

export function parseDeviceSessionPrincipal(input: DeviceSessionPrincipal): DeviceSessionPrincipal {
  if (typeof input !== "object" || input === null) {
    throw new SyncError("SYNC_AUTH_REQUIRED");
  }
  if (!isUuid(input.userId) || !isUuid(input.sessionId)) {
    throw new SyncError("SYNC_AUTH_REQUIRED");
  }
  const deviceId = DeviceIdSchema.safeParse(input.deviceId);
  if (!deviceId.success) {
    throw new SyncError("SYNC_AUTH_REQUIRED", { cause: deviceId.error });
  }
  return {
    userId: input.userId,
    deviceId: deviceId.data,
    sessionId: input.sessionId,
  };
}

export async function requireActiveDeviceSession(
  db: SessionDatabase,
  principalInput: DeviceSessionPrincipal,
  now: Date,
  options?: ResolveActiveDeviceSessionOptions,
): Promise<ActiveDeviceSessionUser> {
  const principal = parseDeviceSessionPrincipal(principalInput);
  const nowMs = now.getTime();
  if (!Number.isSafeInteger(nowMs) || nowMs < 1) {
    throw new SyncError("RECOVERY_REQUIRED");
  }

  const activeSession = await resolveActiveDeviceSession(db, principal, now, options);
  if (activeSession === null) {
    throw new SyncError("SYNC_AUTH_REQUIRED");
  }

  return activeSession;
}
