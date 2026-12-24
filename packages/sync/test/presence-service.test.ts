import { DeviceIdSchema, LogicalTabIdSchema, RoomIdSchema } from "@syncaction/protocol";
import { RoomPresenceService } from "../src/presence-service.js";
import { describe, expect, it } from "vitest";

function makeUuid(prefix: string, n: number): string {
  return `018f${prefix}-4b5c-7d6e-8f90-${n.toString(16).padStart(12, "0")}`;
}

interface FakeUser {
  id: string;
  username: string;
  displayName: string;
}

function createFakeDb(usersById: Map<string, FakeUser>) {
  const tokenFamilyId = makeUuid("9000", 1);
  return {
    selectFrom(table: string) {
      let queriedUserId: string | undefined;
      const builder = {
        innerJoin() {
          return builder;
        },
        select() {
          return builder;
        },
        where(column: string, _op: string, value: unknown) {
          if (
            column === "id" ||
            column === "userId" ||
            column === "users.id" ||
            column === "deviceSessions.userId"
          ) {
            if (
              queriedUserId === undefined ||
              (column.endsWith("id") && table === "users") ||
              column.toLowerCase().includes("userid")
            ) {
              queriedUserId = String(value);
            }
          }
          return builder;
        },
        async executeTakeFirst() {
          if (table === "users") {
            const user = queriedUserId !== undefined ? usersById.get(queriedUserId) : undefined;
            return {
              id: queriedUserId ?? makeUuid("1000", 1),
              username: user?.username ?? `user-${queriedUserId?.slice(-4) ?? "unknown"}`,
              displayName: user?.displayName ?? "User",
              status: "ACTIVE",
            };
          }
          if (table === "deviceSessions") {
            const user = queriedUserId !== undefined ? usersById.get(queriedUserId) : undefined;
            return {
              id: makeUuid("8000", 1),
              username: user?.username ?? `user-${queriedUserId?.slice(-4) ?? "unknown"}`,
              displayName: user?.displayName ?? "User",
              status: "ACTIVE",
              tokenFamilyId,
              generation: 0,
              expiresAt: new Date("2027-01-01T00:00:00.000Z"),
              usedAt: null,
              revokedAt: null,
              replacedBySessionId: null,
            };
          }
          if (table === "roomMemberships") {
            return { roomId: "ok" };
          }
          if (table === "roomTabs") {
            return { logicalTabId: "ok" };
          }
          return undefined;
        },
      };
      return builder;
    },
  } as unknown as ConstructorParameters<typeof RoomPresenceService>[0]["db"];
}

function countMapAndSetIterations<T>(fn: () => T): { result: T; iterations: number } {
  let iterations = 0;
  const origMapIter = Map.prototype[Symbol.iterator];
  const origMapEntries = Map.prototype.entries;
  const origMapValues = Map.prototype.values;
  const origMapKeys = Map.prototype.keys;
  const origSetIter = Set.prototype[Symbol.iterator];

  function wrapIter<V>(iter: MapIterator<V> | SetIterator<V>) {
    const origNext = iter.next.bind(iter);
    iter.next = () => {
      const step = origNext();
      if (!step.done) {
        iterations += 1;
      }
      return step;
    };
    return iter;
  }

  Map.prototype[Symbol.iterator] = function () {
    return wrapIter(origMapIter.call(this));
  };
  Map.prototype.entries = function () {
    return wrapIter(origMapEntries.call(this));
  };
  Map.prototype.values = function () {
    return wrapIter(origMapValues.call(this));
  };
  Map.prototype.keys = function () {
    return wrapIter(origMapKeys.call(this));
  };
  Set.prototype[Symbol.iterator] = function () {
    return wrapIter(origSetIter.call(this));
  };

  try {
    const result = fn();
    return { result, iterations };
  } finally {
    Map.prototype[Symbol.iterator] = origMapIter;
    Map.prototype.entries = origMapEntries;
    Map.prototype.values = origMapValues;
    Map.prototype.keys = origMapKeys;
    Set.prototype[Symbol.iterator] = origSetIter;
  }
}

async function countMapAndSetIterationsAsync<T>(
  fn: () => Promise<T>,
): Promise<{ result: T; iterations: number }> {
  let iterations = 0;
  const origMapIter = Map.prototype[Symbol.iterator];
  const origMapEntries = Map.prototype.entries;
  const origMapValues = Map.prototype.values;
  const origMapKeys = Map.prototype.keys;
  const origSetIter = Set.prototype[Symbol.iterator];

  function wrapIter<V>(iter: MapIterator<V> | SetIterator<V>) {
    const origNext = iter.next.bind(iter);
    iter.next = () => {
      const step = origNext();
      if (!step.done) {
        iterations += 1;
      }
      return step;
    };
    return iter;
  }

  Map.prototype[Symbol.iterator] = function () {
    return wrapIter(origMapIter.call(this));
  };
  Map.prototype.entries = function () {
    return wrapIter(origMapEntries.call(this));
  };
  Map.prototype.values = function () {
    return wrapIter(origMapValues.call(this));
  };
  Map.prototype.keys = function () {
    return wrapIter(origMapKeys.call(this));
  };
  Set.prototype[Symbol.iterator] = function () {
    return wrapIter(origSetIter.call(this));
  };

  try {
    const result = await fn();
    return { result, iterations };
  } finally {
    Map.prototype[Symbol.iterator] = origMapIter;
    Map.prototype.entries = origMapEntries;
    Map.prototype.values = origMapValues;
    Map.prototype.keys = origMapKeys;
    Set.prototype[Symbol.iterator] = origSetIter;
  }
}

describe("RoomPresenceService (room and socket indexing)", () => {
  const sessionId = makeUuid("c000", 1);
  const tabId = LogicalTabIdSchema.parse(makeUuid("b000", 1));

  it("isolates rooms and preserves exact snapshot and delta ordering", async () => {
    const roomA = RoomIdSchema.parse(makeUuid("a000", 1));
    const roomB = RoomIdSchema.parse(makeUuid("a000", 2));
    const userAlice = makeUuid("d000", 2);
    const userBob = makeUuid("d000", 1);
    const device1 = DeviceIdSchema.parse(makeUuid("e000", 1));
    const device2 = DeviceIdSchema.parse(makeUuid("e000", 2));

    const users = new Map<string, FakeUser>([
      [userAlice, { id: userAlice, username: "alice", displayName: "Alice" }],
      [userBob, { id: userBob, username: "bob", displayName: "Bob" }],
    ]);
    let nowMs = new Date("2026-07-27T00:00:00.000Z").getTime();
    const service = new RoomPresenceService({
      db: createFakeDb(users),
      now: () => new Date(nowMs),
    });

    // Insert out of sorted order across roomB and roomA
    await service.update({
      principal: { userId: userBob, deviceId: device2, sessionId },
      socketId: "socket-shared",
      update: { type: "presence.update", protocolVersion: 1, roomId: roomB, logicalTabId: tabId },
    });
    await service.update({
      principal: { userId: userBob, deviceId: device1, sessionId },
      socketId: "socket-shared",
      update: { type: "presence.update", protocolVersion: 1, roomId: roomA, logicalTabId: tabId },
    });
    await service.update({
      principal: { userId: userAlice, deviceId: device2, sessionId },
      socketId: "socket-shared",
      update: { type: "presence.update", protocolVersion: 1, roomId: roomA, logicalTabId: tabId },
    });
    await service.update({
      principal: { userId: userAlice, deviceId: device1, sessionId },
      socketId: "socket-alice-dev1",
      update: { type: "presence.update", protocolVersion: 1, roomId: roomA, logicalTabId: tabId },
    });

    // Verify snapshot ordering: username ("alice" < "bob"), userId, deviceId (device1 < device2)
    expect(
      service.snapshot(roomA).presences.map(({ username, deviceId }) => `${username}:${deviceId}`),
    ).toEqual([`alice:${device1}`, `alice:${device2}`, `bob:${device1}`]);
    expect(
      service
        .snapshotV2(roomA)
        .presences.map(({ username, deviceId }) => `${username}:${deviceId}`),
    ).toEqual([`alice:${device1}`, `alice:${device2}`, `bob:${device1}`]);
    expect(service.onlineUserIds(roomA)).toEqual(new Set([userAlice, userBob]));
    expect(service.onlineUserIds(roomB)).toEqual(new Set([userBob]));
    expect(service.onlineUserIds()).toEqual(new Set([userAlice, userBob]));

    // removeSocketFromRoom removes only socket-shared's entries in roomA, leaving roomB intact
    const removedFromA = service.removeSocketFromRoom("socket-shared", roomA);
    expect(removedFromA).not.toBeNull();
    expect(removedFromA!.onlineUserSetChanged).toBe(true); // bob left roomA, alice still has device1
    expect(removedFromA!.delta.changes).toEqual([
      { kind: "REMOVE", userId: userAlice, deviceId: device2 },
      { kind: "REMOVE", userId: userBob, deviceId: device1 },
    ]);
    expect(service.hasRoomEntries(roomB)).toBe(true);
    expect(service.onlineUserIds(roomA)).toEqual(new Set([userAlice]));

    // Re-add bob to roomA on socket-shared, then removeSocket("socket-shared") sorts rooms by localeCompare
    await service.update({
      principal: { userId: userBob, deviceId: device1, sessionId },
      socketId: "socket-shared",
      update: { type: "presence.update", protocolVersion: 1, roomId: roomA, logicalTabId: tabId },
    });
    const removedAll = service.removeSocket("socket-shared");
    expect(removedAll.map((r) => r.delta.roomId)).toEqual([roomA, roomB]);
    expect(service.hasRoomEntries(roomB)).toBe(false);
    expect(service.onlineUserIds(roomA)).toEqual(new Set([userAlice]));

    // Expired re-appearance emits REMOVE before UPSERT
    nowMs += 30_000;
    const reappeared = await service.update({
      principal: { userId: userAlice, deviceId: device1, sessionId },
      socketId: "socket-alice-dev1",
      update: { type: "presence.update", protocolVersion: 1, roomId: roomA, logicalTabId: tabId },
    });
    expect(reappeared.onlineUserSetChanged).toBe(true);
    expect(reappeared.delta?.changes).toEqual([
      { kind: "REMOVE", userId: userAlice, deviceId: device1 },
      expect.objectContaining({
        kind: "UPSERT",
        presence: expect.objectContaining({ userId: userAlice, deviceId: device1 }),
      }),
    ]);
  });

  it("reindexes socket reassignment without leaking stale socket keys", async () => {
    const roomId = RoomIdSchema.parse(makeUuid("a001", 1));
    const userId = makeUuid("d001", 1);
    const deviceId = DeviceIdSchema.parse(makeUuid("e001", 1));
    const service = new RoomPresenceService({
      db: createFakeDb(
        new Map([[userId, { id: userId, username: "owner", displayName: "Owner" }]]),
      ),
      now: () => new Date("2026-07-27T00:00:00.000Z"),
    });

    await service.update({
      principal: { userId, deviceId, sessionId },
      socketId: "socket-old",
      update: { type: "presence.update", protocolVersion: 1, roomId, logicalTabId: tabId },
    });
    await service.update({
      principal: { userId, deviceId, sessionId },
      socketId: "socket-new",
      update: { type: "presence.update", protocolVersion: 1, roomId, logicalTabId: tabId },
    });

    const staleDisconnect = countMapAndSetIterations(() => service.removeSocket("socket-old"));
    expect(staleDisconnect.result).toEqual([]);
    expect(staleDisconnect.iterations).toBe(0);

    const staleRoomDisconnect = countMapAndSetIterations(() =>
      service.removeSocketFromRoom("socket-old", roomId),
    );
    expect(staleRoomDisconnect.result).toBeNull();
    expect(staleRoomDisconnect.iterations).toBe(0);

    expect(service.hasRoomEntries(roomId)).toBe(true);
    const newDisconnect = service.removeSocket("socket-new");
    expect(newDisconnect).toHaveLength(1);
    expect(newDisconnect[0]?.onlineUserSetChanged).toBe(true);
    expect(service.hasRoomEntries(roomId)).toBe(false);
  });

  it("avoids global scans on room/socket operations and prunes empty maps and socket indexes", async () => {
    let nowMs = new Date("2026-07-27T00:00:00.000Z").getTime();
    const service = new RoomPresenceService({
      db: createFakeDb(new Map()),
      now: () => new Date(nowMs),
    });

    const roomCount = 200;
    const entriesPerRoom = 5;
    const rooms = Array.from({ length: roomCount }, (_, i) =>
      RoomIdSchema.parse(makeUuid("a002", i + 1)),
    );
    for (let r = 0; r < roomCount; r++) {
      const roomId = rooms[r]!;
      for (let m = 0; m < entriesPerRoom; m++) {
        const idx = r * entriesPerRoom + m + 1;
        await service.update({
          principal: {
            userId: makeUuid("d002", idx),
            deviceId: DeviceIdSchema.parse(makeUuid("e002", idx)),
            sessionId,
          },
          socketId: `socket-${idx}`,
          update: { type: "presence.update", protocolVersion: 1, roomId, logicalTabId: tabId },
        });
      }
    }

    const targetRoom = rooms[0]!;
    const targetPrincipal = {
      userId: makeUuid("d002", 1),
      deviceId: DeviceIdSchema.parse(makeUuid("e002", 1)),
      sessionId,
    };

    // Room-scoped and socket-scoped operations must not scan all 1000 entries
    const updateStats = await countMapAndSetIterationsAsync(() =>
      service.update({
        principal: targetPrincipal,
        socketId: "socket-1",
        update: {
          type: "presence.update",
          protocolVersion: 1,
          roomId: targetRoom,
          logicalTabId: tabId,
        },
      }),
    );
    expect(updateStats.iterations).toBeLessThan(50);

    const snapshotStats = countMapAndSetIterations(() => service.snapshot(targetRoom));
    expect(snapshotStats.result.presences).toHaveLength(entriesPerRoom);
    expect(snapshotStats.iterations).toBeLessThan(20);

    const onlineRoomStats = countMapAndSetIterations(() => service.onlineUserIds(targetRoom));
    expect(onlineRoomStats.result.size).toBe(entriesPerRoom);
    expect(onlineRoomStats.iterations).toBeLessThan(20);

    const hasRoomStats = countMapAndSetIterations(() => service.hasRoomEntries(targetRoom));
    expect(hasRoomStats.result).toBe(true);
    expect(hasRoomStats.iterations).toBeLessThan(10);

    const authStats = countMapAndSetIterations(() =>
      service.authorizeRecent({
        principal: targetPrincipal,
        socketId: "socket-1",
        roomId: targetRoom,
        logicalTabId: tabId,
      }),
    );
    expect(authStats.iterations).toBe(0);

    const removeSocketStats = countMapAndSetIterations(() => service.removeSocket("socket-1"));
    expect(removeSocketStats.result).toHaveLength(1);
    expect(removeSocketStats.iterations).toBeLessThan(20);

    // Second removeSocket on already-disconnected socket must do 0 iterations
    const repeatDisconnect = countMapAndSetIterations(() => service.removeSocket("socket-1"));
    expect(repeatDisconnect.result).toEqual([]);
    expect(repeatDisconnect.iterations).toBe(0);

    // Expire all remaining entries and sweep
    nowMs += 30_000;
    const swept = service.sweep();
    expect(swept).toHaveLength(roomCount);
    expect(swept.every((r) => r.onlineUserSetChanged)).toBe(true);

    // After sweep, all empty room maps and socket index entries must be pruned
    const emptySweep = countMapAndSetIterations(() => service.sweep());
    expect(emptySweep.result).toEqual([]);
    expect(emptySweep.iterations).toBe(0);

    const emptyGlobalOnline = countMapAndSetIterations(() => service.onlineUserIds());
    expect(emptyGlobalOnline.result.size).toBe(0);
    expect(emptyGlobalOnline.iterations).toBe(0);

    const expiredSocketRemove = countMapAndSetIterations(() => service.removeSocket("socket-500"));
    expect(expiredSocketRemove.result).toEqual([]);
    expect(expiredSocketRemove.iterations).toBe(0);
  });

  it("evaluates removeSocket and removeSocketFromRoom onlineUserSetChanged against stored entries and transitions on sweep", async () => {
    const roomA = RoomIdSchema.parse(makeUuid("a003", 1));
    const roomB = RoomIdSchema.parse(makeUuid("a003", 2));
    const userAlice = makeUuid("d003", 1);
    const device1 = DeviceIdSchema.parse(makeUuid("e003", 1));
    const device2 = DeviceIdSchema.parse(makeUuid("e003", 2));

    let nowMs = new Date("2026-07-27T00:00:00.000Z").getTime();
    const service = new RoomPresenceService({
      db: createFakeDb(
        new Map([[userAlice, { id: userAlice, username: "alice", displayName: "Alice" }]]),
      ),
      now: () => new Date(nowMs),
      leaseMs: 30_000,
    });

    // Register device1 at t=0 (expires at t=30_000) in roomA and roomB
    await service.update({
      principal: { userId: userAlice, deviceId: device1, sessionId },
      socketId: "socket-dev1",
      update: { type: "presence.update", protocolVersion: 1, roomId: roomA, logicalTabId: tabId },
    });
    await service.update({
      principal: { userId: userAlice, deviceId: device1, sessionId },
      socketId: "socket-dev1",
      update: { type: "presence.update", protocolVersion: 1, roomId: roomB, logicalTabId: tabId },
    });

    // Register device2 at t=10_000 (expires at t=40_000) in roomA and roomB
    nowMs += 10_000;
    await service.update({
      principal: { userId: userAlice, deviceId: device2, sessionId },
      socketId: "socket-dev2-a",
      update: { type: "presence.update", protocolVersion: 1, roomId: roomA, logicalTabId: tabId },
    });
    await service.update({
      principal: { userId: userAlice, deviceId: device2, sessionId },
      socketId: "socket-dev2-b",
      update: { type: "presence.update", protocolVersion: 1, roomId: roomB, logicalTabId: tabId },
    });

    // Advance to t=35_000: device1 is expired (unswept), device2 is still active
    nowMs += 25_000;
    expect(service.onlineUserIds(roomA)).toEqual(new Set([userAlice]));
    expect(service.onlineUserIds(roomB)).toEqual(new Set([userAlice]));

    // Removing the last active device via removeSocket checks stored entries (clock-independent)
    const removedViaSocket = service.removeSocket("socket-dev2-a");
    expect(removedViaSocket).toHaveLength(1);
    expect(removedViaSocket[0]?.onlineUserSetChanged).toBe(false);
    expect(service.onlineUserIds(roomA)).toEqual(new Set());

    // Removing the last active device via removeSocketFromRoom follows the same stored-entry contract
    const removedViaRoom = service.removeSocketFromRoom("socket-dev2-b", roomB);
    expect(removedViaRoom).not.toBeNull();
    expect(removedViaRoom!.onlineUserSetChanged).toBe(false);
    expect(service.onlineUserIds(roomB)).toEqual(new Set());

    // Subsequent sweep removes the expired device1 entries and emits onlineUserSetChanged: true
    const swept = service.sweep();
    expect(swept.map((entry) => entry.delta.roomId)).toEqual([roomA, roomB]);
    expect(swept.every((entry) => entry.onlineUserSetChanged)).toBe(true);
  });
});
