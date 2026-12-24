import type { Database } from "@syncaction/database";
import type { Kysely, Transaction } from "kysely";

export type DeviceSessionDatabase = Kysely<Database> | Transaction<Database>;

export interface DeviceSessionLookupPrincipal {
  userId: string;
  deviceId: string;
  sessionId: string;
}

export interface ActiveDeviceSession {
  username: string;
  displayName: string;
  activeSessionId: string;
  expiresAt: Date;
}

export interface ResolveActiveDeviceSessionOptions {
  /**
   * When set to `"share"`, acquires `FOR SHARE` locks in strict `users -> deviceSessions` order
   * (matching `AccountService` lock ordering) so concurrent `FOR UPDATE` session revocations
   * serialize against in-flight write transactions without blocking concurrent read/write operations
   * on the same session.
   */
  lock?: "share";
}

/**
 * Validates whether a device session principal is currently active, including across
 * multi-generation refresh-token rotations within the same `tokenFamilyId`.
 *
 * Multi-generation rotation invariants enforced by `AccountService.refresh`:
 * 1. Each refresh creates a strictly increasing `generation` (`predecessor.generation + 1`)
 *    within the same `(userId, deviceId, tokenFamilyId)` and sets `usedAt` + `replacedBySessionId`
 *    on the predecessor while leaving `revokedAt = NULL`.
 * 2. Any revocation (logout, password change/reset, replay detection, or admin action) sets
 *    `revokedAt` on all unrevoked rows in the `tokenFamilyId`.
 * 3. Therefore, a connection authenticated with generation `k` remains valid if and only if
 *    `users.status === "ACTIVE"` and either:
 *    - row `k` is the active head (`usedAt IS NULL`, `revokedAt IS NULL`, `expiresAt > now`), or
 *    - row `k` was legitimately rotated (`usedAt IS NOT NULL`, `revokedAt IS NULL`,
 *      `replacedBySessionId IS NOT NULL`) and an active head exists in the same
 *      `(userId, deviceId, tokenFamilyId)` with `id != k`, `generation >= k.generation`,
 *      `usedAt IS NULL`, `revokedAt IS NULL`, `replacedBySessionId IS NULL`, and `expiresAt > now`.
 */
export async function resolveActiveDeviceSession(
  db: DeviceSessionDatabase,
  principal: DeviceSessionLookupPrincipal,
  now: Date,
  options: ResolveActiveDeviceSessionOptions = {},
): Promise<ActiveDeviceSession | null> {
  const nowMs = now.getTime();
  if (!Number.isSafeInteger(nowMs) || nowMs < 1) {
    return null;
  }

  let userQuery = db
    .selectFrom("users")
    .select(["id", "username", "displayName", "status"])
    .where("id", "=", principal.userId);
  if (options.lock === "share") {
    userQuery = userQuery.forShare();
  }
  const user = await userQuery.executeTakeFirst();
  if (user === undefined || user.status !== "ACTIVE") {
    return null;
  }

  let sessionQuery = db
    .selectFrom("deviceSessions")
    .select([
      "id",
      "tokenFamilyId",
      "generation",
      "expiresAt",
      "usedAt",
      "revokedAt",
      "replacedBySessionId",
    ])
    .where("id", "=", principal.sessionId)
    .where("userId", "=", principal.userId)
    .where("deviceId", "=", principal.deviceId);
  if (options.lock === "share") {
    sessionQuery = sessionQuery.forShare();
  }
  const session = await sessionQuery.executeTakeFirst();
  if (session === undefined || session.revokedAt !== null) {
    return null;
  }

  if (session.usedAt === null && session.expiresAt.getTime() > nowMs) {
    return {
      username: user.username,
      displayName: user.displayName,
      activeSessionId: session.id,
      expiresAt: session.expiresAt,
    };
  }

  if (session.usedAt !== null && session.replacedBySessionId !== null) {
    let successorQuery = db
      .selectFrom("deviceSessions")
      .select(["id", "expiresAt"])
      .where("userId", "=", principal.userId)
      .where("deviceId", "=", principal.deviceId)
      .where("tokenFamilyId", "=", session.tokenFamilyId)
      .where("id", "!=", session.id)
      .where("generation", ">=", session.generation)
      .where("usedAt", "is", null)
      .where("revokedAt", "is", null)
      .where("replacedBySessionId", "is", null)
      .where("expiresAt", ">", now);
    if (options.lock === "share") {
      successorQuery = successorQuery.forShare();
    }
    const successor = await successorQuery.executeTakeFirst();
    if (successor !== undefined) {
      return {
        username: user.username,
        displayName: user.displayName,
        activeSessionId: successor.id,
        expiresAt: successor.expiresAt,
      };
    }
  }

  return null;
}
