import {
  DeviceIdSchema,
  LogicalTabIdSchema,
  RoomIdSchema,
  type PointerLeaseUpdate,
  type PointerUpdate,
  type PresenceRecord,
} from "@syncaction/protocol";
import { RoomPointerService, type PointerAuthorizationPort } from "../src/index.js";
import { describe, expect, it } from "vitest";

const roomId = RoomIdSchema.parse("018f8f8e-4b5c-7d6e-8f90-123456789b01");
const logicalTabId = LogicalTabIdSchema.parse("018f8f8e-4b5c-7d6e-8f90-123456789b02");
const userId = "018f8f8e-4b5c-7d6e-8f90-123456789b03";
const secondUserId = "018f8f8e-4b5c-7d6e-8f90-123456789b04";
const deviceId = DeviceIdSchema.parse("018f8f8e-4b5c-7d6e-8f90-123456789b05");
const secondDeviceId = DeviceIdSchema.parse("018f8f8e-4b5c-7d6e-8f90-123456789b06");
const sessionId = "018f8f8e-4b5c-7d6e-8f90-123456789b07";
const leaseId = "018f8f8e-4b5c-7d6e-8f90-123456789b08";
const replacementLeaseId = "018f8f8e-4b5c-7d6e-8f90-123456789b09";
let nowMs = new Date("2026-07-27T00:00:00.000Z").getTime();

const update: PointerUpdate = {
  type: "pointer.update",
  protocolVersion: 1,
  roomId,
  logicalTabId,
  documentRevision: {
    roomEpoch: 0,
    tabUpdatedAtSeq: 1,
  },
  anchor: {
    path: [
      { tagName: "html", nthOfType: 1 },
      { tagName: "body", nthOfType: 1 },
      { tagName: "button", nthOfType: 2 },
    ],
    x: 0.25,
    y: 0.75,
  },
  viewport: { x: 0.4, y: 0.6 },
};

const leaseUpdate: PointerLeaseUpdate = {
  type: "pointer.lease",
  protocolVersion: 1,
  roomId,
  deviceId,
  leaseId,
  logicalTabId,
  documentRevision: update.documentRevision,
  anchor: update.anchor,
};

class FakeAuthorization implements PointerAuthorizationPort {
  public authorizePointer(input: {
    principal: {
      userId: string;
      deviceId: string;
      sessionId: string;
    };
    socketId: unknown;
    roomId: unknown;
    logicalTabId: unknown;
  }): PresenceRecord {
    const second = input.principal.userId === secondUserId;
    return {
      userId: input.principal.userId,
      username: second ? "second" : "owner",
      displayName: second ? "Second" : "Owner",
      deviceId: DeviceIdSchema.parse(input.principal.deviceId),
      logicalTabId,
      expiresAt: nowMs + 30_000,
    };
  }
}

function principal(
  identity: {
    userId: string;
    deviceId: string;
  } = { userId, deviceId },
) {
  return {
    ...identity,
    sessionId,
  };
}

function createPointers(
  options: {
    minimumIntervalMs?: number;
    maxRoomEntries?: number;
  } = {},
): RoomPointerService {
  nowMs = new Date("2026-07-27T00:00:00.000Z").getTime();
  return new RoomPointerService({
    authorization: new FakeAuthorization(),
    now: () => new Date(nowMs),
    ...options,
  });
}

describe("RoomPointerService", () => {
  it("creates and renews one reliable three-second lease", () => {
    const pointers = createPointers();

    const created = pointers.lease({
      principal: principal(),
      socketId: "socket-owner",
      update: leaseUpdate,
    });
    expect(created).toMatchObject({
      ack: {
        type: "pointer.lease.ack",
        roomId,
        leaseId,
        accepted: true,
        expiresAt: nowMs + 3_000,
      },
      event: {
        type: "pointer.lease.event",
        roomId,
        lease: {
          userId,
          deviceId,
          leaseId,
          logicalTabId,
          documentRevision: leaseUpdate.documentRevision,
          anchor: leaseUpdate.anchor,
          expiresAt: nowMs + 3_000,
        },
      },
      replaced: null,
      legacyClear: null,
    });

    nowMs += 2_000;
    const renewed = pointers.lease({
      principal: principal(),
      socketId: "socket-owner",
      update: {
        ...leaseUpdate,
        anchor: null,
      },
    });
    expect(renewed).toMatchObject({
      ack: {
        leaseId,
        expiresAt: nowMs + 3_000,
      },
      event: {
        lease: {
          leaseId,
          anchor: null,
          expiresAt: nowMs + 3_000,
        },
      },
      replaced: null,
    });
    expect(pointers.leaseSnapshot(roomId)).toMatchObject({
      type: "pointer.lease.snapshot",
      roomId,
      leases: [
        expect.objectContaining({
          userId,
          deviceId,
          leaseId,
          expiresAt: nowMs + 3_000,
        }),
      ],
    });
  });

  it("requires a new lease identity for a new document context", () => {
    const pointers = createPointers();
    pointers.lease({
      principal: principal(),
      socketId: "socket-owner",
      update: leaseUpdate,
    });

    expect(() =>
      pointers.lease({
        principal: principal(),
        socketId: "socket-owner",
        update: {
          ...leaseUpdate,
          documentRevision: { roomEpoch: 0, tabUpdatedAtSeq: 2 },
        },
      }),
    ).toThrow(expect.objectContaining({ code: "INVALID_SYNC_MESSAGE" }));

    const replaced = pointers.lease({
      principal: principal(),
      socketId: "socket-owner",
      update: {
        ...leaseUpdate,
        leaseId: replacementLeaseId,
        documentRevision: { roomEpoch: 0, tabUpdatedAtSeq: 2 },
      },
    });
    expect(replaced).toMatchObject({
      event: {
        lease: {
          leaseId: replacementLeaseId,
          documentRevision: { roomEpoch: 0, tabUpdatedAtSeq: 2 },
        },
      },
      replaced: {
        type: "pointer.lease.clear",
        roomId,
        userId,
        deviceId,
        leaseId,
      },
    });
    expect(pointers.leaseSnapshot(roomId).leases).toEqual([
      expect.objectContaining({ leaseId: replacementLeaseId }),
    ]);
  });

  it("rejects a lease that claims another authenticated device", () => {
    const pointers = createPointers();
    expect(() =>
      pointers.lease({
        principal: principal(),
        socketId: "socket-owner",
        update: {
          ...leaseUpdate,
          deviceId: secondDeviceId,
        },
      }),
    ).toThrow(expect.objectContaining({ code: "SYNC_AUTH_REQUIRED" }));
  });

  it("clears reliable leases once on disconnect and exact expiry", () => {
    const pointers = createPointers();
    pointers.lease({
      principal: principal(),
      socketId: "socket-owner",
      update: leaseUpdate,
    });
    expect(pointers.removeSocketLeases("socket-owner")).toEqual([
      {
        type: "pointer.lease.clear",
        protocolVersion: 1,
        roomId,
        userId,
        deviceId,
        leaseId,
      },
    ]);
    expect(pointers.removeSocketLeases("socket-owner")).toEqual([]);

    pointers.lease({
      principal: principal(),
      socketId: "socket-owner",
      update: leaseUpdate,
    });
    nowMs += 2_999;
    expect(pointers.sweepLeases()).toEqual([]);
    nowMs += 1;
    expect(pointers.sweepLeases()).toEqual([
      {
        type: "pointer.lease.clear",
        protocolVersion: 1,
        roomId,
        userId,
        deviceId,
        leaseId,
      },
    ]);
  });

  it("adapts legacy updates to one stable internal lease and synthetic frame", () => {
    const pointers = createPointers({ minimumIntervalMs: 1 });
    const first = pointers.update({
      principal: principal(),
      socketId: "socket-owner",
      update,
    });
    expect(first).toMatchObject({
      event: {
        pointer: {
          userId,
          deviceId,
          viewport: update.viewport,
        },
      },
      leaseEvent: {
        lease: {
          userId,
          deviceId,
          logicalTabId,
        },
      },
      frame: {
        seq: 1,
        xQuantized: 1_638,
        yQuantized: 2_457,
      },
    });
    expect(first.event?.pointer).not.toHaveProperty("leaseId");
    expect(first.event?.pointer).not.toHaveProperty("seq");
    const internalLeaseId = first.leaseEvent?.lease.leaseId;

    nowMs += 1;
    const renewal = pointers.update({
      principal: principal(),
      socketId: "socket-owner",
      update: {
        ...update,
        viewport: { x: 0.5, y: 0.5 },
      },
    });
    expect(renewal).toMatchObject({
      leaseEvent: { lease: { leaseId: internalLeaseId } },
      frame: { leaseId: internalLeaseId, seq: 2 },
      replacedLease: null,
    });

    nowMs += 1;
    const changedDocument = pointers.update({
      principal: principal(),
      socketId: "socket-owner",
      update: {
        ...update,
        documentRevision: { roomEpoch: 0, tabUpdatedAtSeq: 2 },
      },
    });
    expect(changedDocument.leaseEvent?.lease.leaseId).not.toBe(internalLeaseId);
    expect(changedDocument).toMatchObject({
      replacedLease: { leaseId: internalLeaseId },
      frame: { seq: 1 },
    });
  });

  it("derives identity/color/expiry and drops over-rate updates without replacing state", () => {
    const pointers = createPointers();

    const first = pointers.update({
      principal: principal(),
      socketId: "socket-owner",
      update,
    });
    expect(first).toMatchObject({
      ack: {
        roomId,
        accepted: true,
        expiresAt: nowMs + 3_000,
      },
      event: {
        roomId,
        pointer: {
          userId,
          username: "owner",
          displayName: "Owner",
          deviceId,
          color: expect.stringMatching(/^#[0-9a-f]{6}$/u),
          logicalTabId,
          documentRevision: update.documentRevision,
          anchor: update.anchor,
          viewport: update.viewport,
          expiresAt: nowMs + 3_000,
        },
      },
    });

    nowMs += 40;
    expect(
      pointers.update({
        principal: principal(),
        socketId: "socket-owner",
        update: {
          ...update,
          viewport: { x: 0.9, y: 0.9 },
        },
      }),
    ).toEqual({
      ack: {
        type: "pointer.ack",
        protocolVersion: 1,
        roomId,
        accepted: false,
        expiresAt: null,
      },
      event: null,
    });
    expect(pointers.snapshot(roomId).pointers[0]?.viewport).toEqual(update.viewport);
    expect(JSON.stringify(first)).not.toMatch(/https?:|selector|className|text|password|token/iu);
  });

  it("replaces a device with its newer socket and ignores a stale disconnect", () => {
    const pointers = createPointers({ minimumIntervalMs: 1 });
    pointers.update({
      principal: principal(),
      socketId: "socket-old",
      update,
    });
    nowMs += 1;
    pointers.update({
      principal: principal(),
      socketId: "socket-new",
      update: {
        ...update,
        viewport: { x: 0.8, y: 0.7 },
      },
    });

    expect(pointers.removeSocket("socket-old")).toEqual([]);
    expect(pointers.snapshot(roomId).pointers).toHaveLength(1);
    expect(pointers.removeSocket("socket-new")).toEqual([
      {
        type: "pointer.clear",
        protocolVersion: 1,
        roomId,
        userId,
        deviceId,
      },
    ]);
  });

  it("expires exactly at three seconds and returns deterministic clear events", () => {
    const pointers = createPointers();
    pointers.update({
      principal: principal(),
      socketId: "socket-owner",
      update,
    });

    nowMs += 2_999;
    expect(pointers.sweep()).toEqual([]);
    expect(pointers.snapshot(roomId).pointers).toHaveLength(1);
    nowMs += 1;
    expect(pointers.sweep()).toEqual([
      {
        type: "pointer.clear",
        protocolVersion: 1,
        roomId,
        userId,
        deviceId,
      },
    ]);
    expect(pointers.snapshot(roomId).pointers).toEqual([]);
  });

  it("bounds each room while allowing an existing identity to refresh", () => {
    const pointers = createPointers({
      minimumIntervalMs: 1,
      maxRoomEntries: 1,
    });
    pointers.update({
      principal: principal(),
      socketId: "socket-owner",
      update,
    });
    nowMs += 1;
    expect(() =>
      pointers.update({
        principal: principal({
          userId: secondUserId,
          deviceId: secondDeviceId,
        }),
        socketId: "socket-second",
        update,
      }),
    ).toThrow(expect.objectContaining({ code: "OPERATION_RATE_LIMITED" }));
    expect(() =>
      pointers.update({
        principal: principal(),
        socketId: "socket-owner",
        update,
      }),
    ).not.toThrow();
  });

  it("rejects invalid options, socket IDs, clocks, and malformed updates", () => {
    expect(
      () =>
        new RoomPointerService({
          authorization: new FakeAuthorization(),
          leaseMs: 3_001,
        }),
    ).toThrow(expect.objectContaining({ code: "INVALID_SYNC_MESSAGE" }));
    const pointers = createPointers();
    expect(() =>
      pointers.update({
        principal: principal(),
        socketId: "",
        update,
      }),
    ).toThrow(expect.objectContaining({ code: "INVALID_SYNC_MESSAGE" }));
    expect(() =>
      pointers.update({
        principal: principal(),
        socketId: "socket-owner",
        update: { ...update, viewport: { x: 2, y: 0 } },
      }),
    ).toThrow(expect.objectContaining({ code: "INVALID_SYNC_MESSAGE" }));

    nowMs = Number.NaN;
    expect(() =>
      pointers.update({
        principal: principal(),
        socketId: "socket-owner",
        update,
      }),
    ).toThrow(expect.objectContaining({ code: "RECOVERY_REQUIRED" }));
  });

  it("isolates rooms, handles lease socket reassignment, and preserves clear ordering", () => {
    const roomA = RoomIdSchema.parse("018f8f8e-4b5c-7d6e-8f90-123456789c01");
    const roomB = RoomIdSchema.parse("018f8f8e-4b5c-7d6e-8f90-123456789c02");
    const leaseA = "018f8f8e-4b5c-7d6e-8f90-123456789c11";
    const leaseB = "018f8f8e-4b5c-7d6e-8f90-123456789c12";
    const pointers = createPointers({ minimumIntervalMs: 1 });

    // Create leases in roomB and roomA on socket-old
    pointers.lease({
      principal: principal(),
      socketId: "socket-old",
      update: { ...leaseUpdate, roomId: roomB, leaseId: leaseB },
    });
    pointers.lease({
      principal: principal(),
      socketId: "socket-old",
      update: { ...leaseUpdate, roomId: roomA, leaseId: leaseA },
    });

    // Reassign roomA lease to socket-new with same leaseId
    nowMs += 100;
    pointers.lease({
      principal: principal(),
      socketId: "socket-new",
      update: { ...leaseUpdate, roomId: roomA, leaseId: leaseA },
    });

    expect(
      pointers.findActiveLease({
        principal: principal(),
        socketId: "socket-old",
        roomId: roomA,
        leaseId: leaseA,
      }),
    ).toBeNull();
    expect(
      pointers.findActiveLease({
        principal: principal(),
        socketId: "socket-new",
        roomId: roomA,
        leaseId: leaseA,
      }),
    ).toMatchObject({ leaseId: leaseA });

    // Disconnecting socket-old clears only roomB, leaving roomA intact
    expect(pointers.removeSocketLeases("socket-old")).toEqual([
      {
        type: "pointer.lease.clear",
        protocolVersion: 1,
        roomId: roomB,
        userId,
        deviceId,
        leaseId: leaseB,
      },
    ]);
    expect(pointers.leaseSnapshot(roomA).leases).toHaveLength(1);
    expect(pointers.leaseSnapshot(roomB).leases).toEqual([]);

    // Disconnecting socket-new clears roomA
    expect(pointers.removeSocketLeases("socket-new")).toEqual([
      {
        type: "pointer.lease.clear",
        protocolVersion: 1,
        roomId: roomA,
        userId,
        deviceId,
        leaseId: leaseA,
      },
    ]);
    expect(pointers.leaseSnapshot(roomA).leases).toEqual([]);

    // Multi-room legacy pointers sorted by roomId, userId, deviceId on removeSocket
    pointers.update({
      principal: principal(),
      socketId: "socket-multi",
      update: { ...update, roomId: roomB },
    });
    nowMs += 1;
    pointers.update({
      principal: principal(),
      socketId: "socket-multi",
      update: { ...update, roomId: roomA },
    });
    expect(pointers.removeSocket("socket-multi").map((msg) => msg.roomId)).toEqual([roomA, roomB]);
  });

  it("avoids global scans on room/socket operations and prunes empty maps and socket indexes", () => {
    const pointers = createPointers({ minimumIntervalMs: 1 });
    const roomCount = 200;
    const entriesPerRoom = 5;
    const rooms = Array.from({ length: roomCount }, (_, i) =>
      RoomIdSchema.parse(`018fa100-4b5c-7d6e-8f90-${(i + 1).toString(16).padStart(12, "0")}`),
    );
    const makeId = (prefix: string, n: number) =>
      `018f${prefix}-4b5c-7d6e-8f90-${n.toString(16).padStart(12, "0")}`;

    for (let r = 0; r < roomCount; r++) {
      const targetRoom = rooms[r]!;
      for (let m = 0; m < entriesPerRoom; m++) {
        const idx = r * entriesPerRoom + m + 1;
        pointers.update({
          principal: principal({
            userId: makeId("d100", idx),
            deviceId: DeviceIdSchema.parse(makeId("e100", idx)),
          }),
          socketId: `socket-${idx}`,
          update: { ...update, roomId: targetRoom },
        });
      }
    }

    const targetRoom = rooms[0]!;
    const targetPrincipal = principal({
      userId: makeId("d100", 1),
      deviceId: DeviceIdSchema.parse(makeId("e100", 1)),
    });

    function countIterations<T>(fn: () => T): { result: T; iterations: number } {
      let iterations = 0;
      const origMapIter = Map.prototype[Symbol.iterator];
      const origMapEntries = Map.prototype.entries;
      const origMapValues = Map.prototype.values;
      const origMapKeys = Map.prototype.keys;
      const origSetIter = Set.prototype[Symbol.iterator];

      function wrap<V>(iter: MapIterator<V> | SetIterator<V>) {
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
        return wrap(origMapIter.call(this));
      };
      Map.prototype.entries = function () {
        return wrap(origMapEntries.call(this));
      };
      Map.prototype.values = function () {
        return wrap(origMapValues.call(this));
      };
      Map.prototype.keys = function () {
        return wrap(origMapKeys.call(this));
      };
      Set.prototype[Symbol.iterator] = function () {
        return wrap(origSetIter.call(this));
      };

      try {
        return { result: fn(), iterations };
      } finally {
        Map.prototype[Symbol.iterator] = origMapIter;
        Map.prototype.entries = origMapEntries;
        Map.prototype.values = origMapValues;
        Map.prototype.keys = origMapKeys;
        Set.prototype[Symbol.iterator] = origSetIter;
      }
    }

    nowMs += 2;
    const updateStats = countIterations(() =>
      pointers.update({
        principal: targetPrincipal,
        socketId: "socket-1",
        update: { ...update, roomId: targetRoom },
      }),
    );
    expect(updateStats.iterations).toBeLessThan(30);

    const snapshotStats = countIterations(() => pointers.snapshot(targetRoom));
    expect(snapshotStats.result.pointers).toHaveLength(entriesPerRoom);
    expect(snapshotStats.iterations).toBeLessThan(20);

    const leaseSnapshotStats = countIterations(() => pointers.leaseSnapshot(targetRoom));
    expect(leaseSnapshotStats.result.leases).toHaveLength(entriesPerRoom);
    expect(leaseSnapshotStats.iterations).toBeLessThan(20);

    const removeSocketStats = countIterations(() => pointers.removeSocket("socket-1"));
    expect(removeSocketStats.result).toHaveLength(1);
    expect(removeSocketStats.iterations).toBeLessThan(10);

    const removeSocketLeasesStats = countIterations(() => pointers.removeSocketLeases("socket-1"));
    expect(removeSocketLeasesStats.result).toHaveLength(1);
    expect(removeSocketLeasesStats.iterations).toBeLessThan(10);

    // Stale socket disconnect must do 0 iterations
    expect(countIterations(() => pointers.removeSocket("socket-1")).iterations).toBe(0);
    expect(countIterations(() => pointers.removeSocketLeases("socket-1")).iterations).toBe(0);

    // Expire all remaining entries and sweep
    nowMs += 3_000;
    expect(pointers.sweep()).toHaveLength(roomCount * entriesPerRoom - 1);
    expect(pointers.sweepLeases()).toHaveLength(roomCount * entriesPerRoom - 1);

    // Empty room maps and socket index entries must be pruned
    const emptySweep = countIterations(() => pointers.sweep());
    expect(emptySweep.result).toEqual([]);
    expect(emptySweep.iterations).toBe(0);

    const emptyLeaseSweep = countIterations(() => pointers.sweepLeases());
    expect(emptyLeaseSweep.result).toEqual([]);
    expect(emptyLeaseSweep.iterations).toBe(0);

    expect(countIterations(() => pointers.removeSocket("socket-500")).iterations).toBe(0);
    expect(countIterations(() => pointers.removeSocketLeases("socket-500")).iterations).toBe(0);
  });

  it("reclaims auxiliary socket rate-limit and legacy frame sequence state on disconnect and expiry", () => {
    const pointers = createPointers({ minimumIntervalMs: 80 });

    const first = pointers.update({
      principal: principal(),
      socketId: "socket-owner",
      update,
    });
    expect(first.ack.accepted).toBe(true);
    expect(first.frame?.seq).toBe(1);

    // Within minimumIntervalMs, updates on the same socket are rate-limited
    nowMs += 10;
    const rateLimited = pointers.update({
      principal: principal(),
      socketId: "socket-owner",
      update,
    });
    expect(rateLimited.ack.accepted).toBe(false);

    // removeSocket reclaims #lastAcceptedAtBySocket so a reconnect is not rate-limited
    expect(pointers.removeSocket("socket-owner")).toHaveLength(1);
    const afterSocketRemove = pointers.update({
      principal: principal(),
      socketId: "socket-owner",
      update,
    });
    expect(afterSocketRemove.ack.accepted).toBe(true);
    // Lease was still active, so frame sequence continues on the same internal lease
    expect(afterSocketRemove.leaseEvent?.lease.leaseId).toBe(first.leaseEvent?.lease.leaseId);
    expect(afterSocketRemove.frame?.seq).toBe(2);

    // removeSocketLeases deletes the lease and reclaims #legacyFrameSequenceByLease
    expect(pointers.removeSocketLeases("socket-owner")).toHaveLength(1);
    expect(pointers.removeSocket("socket-owner")).toHaveLength(1);

    const afterLeaseRemove = pointers.update({
      principal: principal(),
      socketId: "socket-owner",
      update,
    });
    expect(afterLeaseRemove.ack.accepted).toBe(true);
    expect(afterLeaseRemove.leaseEvent?.lease.leaseId).not.toBe(first.leaseEvent?.lease.leaseId);
    expect(afterLeaseRemove.frame?.seq).toBe(1);

    // Expiry via sweepLeases also reclaims #legacyFrameSequenceByLease
    nowMs += 3_000;
    expect(pointers.sweepLeases()).toHaveLength(1);
    expect(pointers.sweep()).toHaveLength(1);

    const afterSweep = pointers.update({
      principal: principal(),
      socketId: "socket-owner",
      update,
    });
    expect(afterSweep.ack.accepted).toBe(true);
    expect(afterSweep.leaseEvent?.lease.leaseId).not.toBe(
      afterLeaseRemove.leaseEvent?.lease.leaseId,
    );
    expect(afterSweep.frame?.seq).toBe(1);
  });
});
