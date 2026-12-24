import type { Database } from "@syncaction/database";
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

export interface ActiveDeviceSessionUser {
  username: string;
  displayName: string;
}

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
): Promise<ActiveDeviceSessionUser> {
  const principal = parseDeviceSessionPrincipal(principalInput);
  const nowMs = now.getTime();
  if (!Number.isSafeInteger(nowMs) || nowMs < 1) {
    throw new SyncError("RECOVERY_REQUIRED");
  }

  const session = await db
    .selectFrom("deviceSessions")
    .innerJoin("users", "users.id", "deviceSessions.userId")
    .select([
      "users.username",
      "users.displayName",
      "users.status",
      "deviceSessions.tokenFamilyId",
      "deviceSessions.expiresAt",
      "deviceSessions.usedAt",
      "deviceSessions.revokedAt",
      "deviceSessions.replacedBySessionId",
    ])
    .where("deviceSessions.id", "=", principal.sessionId)
    .where("users.id", "=", principal.userId)
    .where("deviceSessions.userId", "=", principal.userId)
    .where("deviceSessions.deviceId", "=", principal.deviceId)
    .executeTakeFirst();
  if (session === undefined || session.status !== "ACTIVE") {
    throw new SyncError("SYNC_AUTH_REQUIRED");
  }

  const originalIsActive =
    session.usedAt === null && session.revokedAt === null && session.expiresAt.getTime() > nowMs;
  let rotatedSuccessorIsActive = false;
  if (
    !originalIsActive &&
    session.usedAt !== null &&
    session.revokedAt === null &&
    session.replacedBySessionId !== null
  ) {
    const successor = await db
      .selectFrom("deviceSessions")
      .select("id")
      .where("userId", "=", principal.userId)
      .where("deviceId", "=", principal.deviceId)
      .where("tokenFamilyId", "=", session.tokenFamilyId)
      .where("usedAt", "is", null)
      .where("revokedAt", "is", null)
      .where("expiresAt", ">", now)
      .executeTakeFirst();
    rotatedSuccessorIsActive = successor !== undefined;
  }
  if (!originalIsActive && !rotatedSuccessorIsActive) {
    throw new SyncError("SYNC_AUTH_REQUIRED");
  }

  return {
    username: session.username,
    displayName: session.displayName,
  };
}
