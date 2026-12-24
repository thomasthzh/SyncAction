import {
  AnnotationAckV2Schema as AnnotationAckSchema,
  AnnotationCommittedOperationV2Schema as AnnotationCommittedOperationSchema,
  AnnotationDeltaV2MessageSchema as AnnotationDeltaMessageSchema,
  AnnotationSnapshotV2MessageSchema as AnnotationSnapshotMessageSchema,
  AnnotationStrokeDraftSchema as LegacyAnnotationStrokeDraftSchema,
  AnnotationStrokeDraftV2Schema as AnnotationStrokeDraftSchema,
  type AnnotationOperationV2 as AnnotationOperation,
} from "@syncaction/protocol";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  AnnotationReplica,
  AnnotationReplicaRecordSchema,
  annotationReplicaStorageKey,
  type AnnotationReplicaStorageArea,
} from "../src/annotation-replica.js";
import { DEFAULT_SERVER_PROFILE_ID } from "../src/server-profile.js";

const roomId = "018f8f8e-4b5c-7d6e-8f90-123456789d01";
const logicalTabId = "018f8f8e-4b5c-7d6e-8f90-123456789d02";
const actorUserId = "018f8f8e-4b5c-7d6e-8f90-123456789d03";
const otherUserId = "018f8f8e-4b5c-7d6e-8f90-123456789d08";
const strokeId = "018f8f8e-4b5c-7d6e-8f90-123456789d04";
const clientOpId = "018f8f8e-4b5c-7d6e-8f90-123456789d05";
const secondClientOpId = "018f8f8e-4b5c-7d6e-8f90-123456789d06";
const pageKey = "A".repeat(43);
const otherPageKey = "B".repeat(43);
const now = 1_785_120_000_000;
const contentSignature = {
  signatureVersion: 1,
  digest: "S".repeat(43),
};

const context = {
  roomId,
  logicalTabId,
  documentRevision: {
    roomEpoch: 2,
    tabUpdatedAtSeq: 4,
  },
  frameKey: "top",
} as const;

const draft = AnnotationStrokeDraftSchema.parse({
  strokeId,
  frameKey: "top",
  anchor: {
    type: "document",
    layoutSignature: {
      widthCssPx: 1440,
      heightCssPx: 2400,
    },
  },
  points: [
    { x: 0.1, y: 0.2, pressure: 0.5 },
    { x: 0.2, y: 0.3, pressure: 0.7 },
  ],
  rgb: { r: 12, g: 34, b: 56 },
  width: 6,
  contentSignature,
});

const createOperation: AnnotationOperation = {
  type: "stroke.create",
  stroke: draft,
};
const legacyDraftInput: Record<string, unknown> = structuredClone(draft);
Reflect.deleteProperty(legacyDraftInput, "contentSignature");
const legacyDraft = LegacyAnnotationStrokeDraftSchema.parse(legacyDraftInput);

class MemoryArea implements AnnotationReplicaStorageArea {
  public readonly values = new Map<string, unknown>();
  public readonly writes: Array<{ key: string; value: unknown }> = [];

  public async get(key: string): Promise<Record<string, unknown>> {
    return this.values.has(key) ? { [key]: structuredClone(this.values.get(key)) } : {};
  }

  public async set(items: Record<string, unknown>): Promise<void> {
    for (const [key, value] of Object.entries(items)) {
      this.values.set(key, structuredClone(value));
      this.writes.push({ key, value: structuredClone(value) });
    }
  }
}

function snapshot(
  input: {
    key?: string;
    annotationSeq?: number;
    includeStroke?: boolean;
  } = {},
) {
  return AnnotationSnapshotMessageSchema.parse({
    type: "annotation.snapshot.v2",
    protocolVersion: 1,
    ...context,
    pageKey: input.key ?? pageKey,
    annotationSeq: input.annotationSeq ?? 0,
    strokes:
      input.includeStroke === true
        ? [
            {
              ...draft,
              authorUserId: actorUserId,
              lockedAtServerMs: null,
              version: 1,
              createdAtServerMs: now,
              deletedAtServerMs: null,
            },
          ]
        : [],
  });
}

function committed(input: { sequence?: number; operationId?: string } = {}) {
  return AnnotationCommittedOperationSchema.parse({
    type: "annotation.committed.v2",
    protocolVersion: 1,
    clientOpId: input.operationId ?? clientOpId,
    roomId,
    pageKey,
    annotationSeq: input.sequence ?? 1,
    actorUserId,
    operation: createOperation,
    results: [
      {
        strokeId,
        accepted: true,
        code: null,
        version: 1,
      },
    ],
    createdAtServerMs: now,
  });
}

let area: MemoryArea;
let replica: AnnotationReplica;

beforeEach(() => {
  area = new MemoryArea();
  replica = new AnnotationReplica({
    area,
    profileId: DEFAULT_SERVER_PROFILE_ID,
    userId: actorUserId,
    now: () => now,
  });
});

describe("AnnotationReplica durable final-operation lifecycle", () => {
  it("persists the local draft and operation before returning it for submission", async () => {
    await replica.applySnapshot(snapshot());

    const queued = await replica.enqueueFinalOperation({
      roomId,
      pageKey,
      clientOpId,
      operation: createOperation,
      localDraft: draft,
    });

    expect(queued.outbox).toHaveLength(1);
    expect(queued.localDrafts).toEqual([
      {
        clientOpId,
        draft,
        status: "PENDING",
        errorCode: null,
      },
    ]);
    expect(area.writes.at(-1)).toMatchObject({
      key: annotationReplicaStorageKey(DEFAULT_SERVER_PROFILE_ID, actorUserId, roomId, pageKey),
      value: {
        outbox: [{ clientOpId, operation: createOperation, state: "QUEUED" }],
        localDrafts: [{ clientOpId, draft }],
      },
    });
  });

  it("durably retries and discards a failed local draft with its outbox operation", async () => {
    await replica.applySnapshot(snapshot());
    await replica.enqueueFinalOperation({
      roomId,
      pageKey,
      clientOpId,
      operation: createOperation,
      localDraft: draft,
    });
    const failed = await replica.markTransportFailure(roomId, pageKey, clientOpId);
    expect(failed.localDrafts[0]).toMatchObject({
      status: "ERROR",
      errorCode: "ANNOTATION_OFFLINE",
    });

    const retried = await replica.retryLocalDraft(roomId, pageKey, strokeId);
    expect(retried.localDrafts[0]).toMatchObject({
      status: "PENDING",
      errorCode: null,
    });
    expect(retried.outbox[0]).toMatchObject({
      state: "QUEUED",
      acknowledgement: null,
      errorCode: null,
    });

    const discarded = await replica.discardLocalDraft(roomId, pageKey, strokeId);
    expect(discarded.localDrafts).toEqual([]);
    expect(discarded.outbox).toEqual([]);
    expect((await replica.load(roomId, pageKey)).localDrafts).toEqual([]);
  });

  it("does not retry a terminal server rejection with the same operation ID", async () => {
    await replica.applySnapshot(snapshot());
    await replica.enqueueFinalOperation({
      roomId,
      pageKey,
      clientOpId,
      operation: createOperation,
      localDraft: draft,
    });
    await replica.applyAcknowledgement(
      pageKey,
      AnnotationAckSchema.parse({
        type: "annotation.ack.v2",
        protocolVersion: 1,
        clientOpId,
        roomId,
        accepted: false,
        code: "ANNOTATION_CLIENT_OP_REUSE",
        pageKey,
        annotationSeq: null,
        results: [],
      }),
    );

    await expect(replica.retryLocalDraft(roomId, pageKey, strokeId)).rejects.toThrow(
      "ANNOTATION_DRAFT_NOT_RETRYABLE",
    );
    expect((await replica.load(roomId, pageKey)).localDrafts).toMatchObject([
      {
        status: "ERROR",
        errorCode: "ANNOTATION_CLIENT_OP_REUSE",
      },
    ]);
  });

  it("keeps an accepted draft until a committed operation or covering snapshot confirms it", async () => {
    await replica.applySnapshot(snapshot());
    await replica.enqueueFinalOperation({
      roomId,
      pageKey,
      clientOpId,
      operation: createOperation,
      localDraft: draft,
    });
    const acknowledgement = AnnotationAckSchema.parse({
      type: "annotation.ack.v2",
      protocolVersion: 1,
      clientOpId,
      roomId,
      accepted: true,
      code: null,
      pageKey,
      annotationSeq: 1,
      results: [
        {
          strokeId,
          accepted: true,
          code: null,
          version: 1,
        },
      ],
    });

    const acknowledged = await replica.applyAcknowledgement(pageKey, acknowledgement);
    expect(acknowledged.outbox).toMatchObject([
      {
        clientOpId,
        state: "ACKNOWLEDGED",
        acknowledgement: {
          accepted: true,
          annotationSeq: 1,
        },
      },
    ]);
    expect(acknowledged.localDrafts).toHaveLength(1);

    const confirmed = await replica.applyCommitted(committed());
    expect(confirmed.kind).toBe("APPLIED");
    expect(confirmed.record.outbox).toEqual([]);
    expect(confirmed.record.localDrafts).toEqual([]);
    expect(confirmed.record.confirmedSnapshot?.strokes).toHaveLength(1);
  });

  it("dedupes an ACK-lost restart by retaining the same client operation ID until snapshot confirmation", async () => {
    await replica.applySnapshot(snapshot());
    await replica.enqueueFinalOperation({
      roomId,
      pageKey,
      clientOpId,
      operation: createOperation,
      localDraft: draft,
    });

    const restarted = new AnnotationReplica({
      area,
      profileId: DEFAULT_SERVER_PROFILE_ID,
      userId: actorUserId,
      now: () => now + 1,
    });
    const pending = await restarted.getRetryableOperations(roomId, pageKey);
    expect(pending).toEqual([
      {
        clientOpId,
        frameKey: "top",
        baseAnnotationSeq: 0,
        operation: createOperation,
      },
    ]);

    const recovered = await restarted.applySnapshot(
      snapshot({ annotationSeq: 1, includeStroke: true }),
    );
    expect(recovered.outbox).toEqual([]);
    expect(recovered.localDrafts).toEqual([]);
    expect(recovered.confirmedSnapshot?.annotationSeq).toBe(1);
  });
});

describe("AnnotationReplica recovery and isolation", () => {
  it("isolates the same user, room, and page between server profiles", async () => {
    const first = new AnnotationReplica({
      area,
      profileId: "server-a",
      userId: actorUserId,
      now: () => now,
    });
    const second = new AnnotationReplica({
      area,
      profileId: "server-b",
      userId: actorUserId,
      now: () => now + 1,
    });

    await first.applySnapshot(snapshot({ annotationSeq: 1 }));
    await second.applySnapshot(snapshot({ annotationSeq: 7 }));

    expect((await first.load(roomId, pageKey)).confirmedSnapshot?.annotationSeq).toBe(1);
    expect((await second.load(roomId, pageKey)).confirmedSnapshot?.annotationSeq).toBe(7);
  });

  it("migrates a v2 annotation record only into the default server profile", async () => {
    const legacyKey = `syncaction.annotation-replica.v2.${actorUserId}.${roomId}.${pageKey}`;
    area.values.set(legacyKey, {
      schemaVersion: 2,
      userId: actorUserId,
      roomId,
      pageKey,
      mode: "SYNCED",
      confirmedSnapshot: {
        annotationSeq: 4,
        strokes: [],
      },
      outbox: [],
      localDrafts: [],
      quarantineReason: null,
      updatedAtMs: now - 1,
    });

    const migrated = await replica.load(roomId, pageKey);

    expect(migrated).toMatchObject({
      schemaVersion: 3,
      profileId: DEFAULT_SERVER_PROFILE_ID,
      confirmedSnapshot: { annotationSeq: 4 },
    });
    expect(
      area.values.get(
        annotationReplicaStorageKey(DEFAULT_SERVER_PROFILE_ID, actorUserId, roomId, pageKey),
      ),
    ).toEqual(migrated);

    const custom = new AnnotationReplica({
      area,
      profileId: "server-a",
      userId: actorUserId,
      now: () => now + 1,
    });
    expect((await custom.load(roomId, pageKey)).confirmedSnapshot).toBeNull();
  });

  it("upgrades an unsigned v0.8.1 confirmed snapshot without rewriting its geometry", async () => {
    const storageKey = annotationReplicaStorageKey(
      DEFAULT_SERVER_PROFILE_ID,
      actorUserId,
      roomId,
      pageKey,
    );
    const legacyStroke = {
      ...legacyDraft,
      authorUserId: actorUserId,
      lockedAtServerMs: null,
      version: 1,
      createdAtServerMs: now - 10,
      deletedAtServerMs: null,
    };
    area.values.set(storageKey, {
      schemaVersion: 3,
      profileId: DEFAULT_SERVER_PROFILE_ID,
      userId: actorUserId,
      roomId,
      pageKey,
      mode: "SYNCED",
      confirmedSnapshot: {
        annotationSeq: 4,
        strokes: [legacyStroke],
      },
      outbox: [],
      localDrafts: [],
      quarantineReason: null,
      updatedAtMs: now - 1,
    });

    const migrated = await replica.load(roomId, pageKey);

    expect(migrated).toMatchObject({
      mode: "SYNCED",
      confirmedSnapshot: {
        annotationSeq: 4,
        strokes: [{ ...legacyStroke, contentSignature: null }],
      },
    });
    expect(area.values.get(storageKey)).toEqual(migrated);
  });

  it("quarantines an unreadable record without overwriting potentially recoverable raw drafts", async () => {
    const storageKey = annotationReplicaStorageKey(
      DEFAULT_SERVER_PROFILE_ID,
      actorUserId,
      roomId,
      pageKey,
    );
    const raw = {
      schemaVersion: 999,
      userId: actorUserId,
      roomId,
      pageKey,
      localDrafts: [{ clientOpId, draft }],
      futureField: "preserve-me",
    };
    area.values.set(storageKey, structuredClone(raw));

    const quarantined = await replica.load(roomId, pageKey);

    expect(quarantined).toMatchObject({
      mode: "QUARANTINED",
      quarantineReason: "CORRUPT_ANNOTATION_REPLICA",
    });
    expect(area.values.get(storageKey)).toEqual(raw);
    expect(area.writes).toEqual([]);
  });

  it("never regresses or rewrites an equal-sequence authoritative snapshot", async () => {
    await replica.applySnapshot(snapshot({ annotationSeq: 2, includeStroke: true }));

    await expect(
      replica.applySnapshot(snapshot({ annotationSeq: 1, includeStroke: false })),
    ).rejects.toThrow("ANNOTATION_SNAPSHOT_REGRESSION");
    await expect(
      replica.applySnapshot(snapshot({ annotationSeq: 2, includeStroke: false })),
    ).rejects.toThrow("ANNOTATION_SNAPSHOT_CONFLICT");

    const retained = await replica.load(roomId, pageKey);
    expect(retained.confirmedSnapshot?.annotationSeq).toBe(2);
    expect(retained.confirmedSnapshot?.strokes).toHaveLength(1);
  });

  it("removes a replayed mutation after its dedupe ACK is already covered by a full snapshot", async () => {
    await replica.applySnapshot(snapshot({ annotationSeq: 1, includeStroke: true }));
    const deleteOperation: AnnotationOperation = {
      type: "stroke.delete",
      items: [{ strokeId, expectedVersion: 1 }],
    };
    await replica.enqueueFinalOperation({
      roomId,
      pageKey,
      clientOpId: secondClientOpId,
      operation: deleteOperation,
      frameKey: "top",
    });
    await replica.applySnapshot(snapshot({ annotationSeq: 2, includeStroke: false }));

    const recovered = await replica.applyAcknowledgement(
      pageKey,
      AnnotationAckSchema.parse({
        type: "annotation.ack.v2",
        protocolVersion: 1,
        clientOpId: secondClientOpId,
        roomId,
        accepted: true,
        code: null,
        pageKey,
        annotationSeq: 2,
        results: [
          {
            strokeId,
            accepted: true,
            code: null,
            version: 2,
          },
        ],
      }),
    );

    expect(recovered.outbox).toEqual([]);
  });

  it("does not retain terminally rejected mutations without a user-visible draft", async () => {
    await replica.applySnapshot(snapshot({ annotationSeq: 1, includeStroke: true }));
    const deleteOperation: AnnotationOperation = {
      type: "stroke.delete",
      items: [{ strokeId, expectedVersion: 1 }],
    };
    await replica.enqueueFinalOperation({
      roomId,
      pageKey,
      clientOpId: secondClientOpId,
      operation: deleteOperation,
      frameKey: "top",
    });

    const rejected = await replica.applyAcknowledgement(
      pageKey,
      AnnotationAckSchema.parse({
        type: "annotation.ack.v2",
        protocolVersion: 1,
        clientOpId: secondClientOpId,
        roomId,
        accepted: false,
        code: "DOCUMENT_UNAUTHORIZED",
        pageKey,
        annotationSeq: null,
        results: [],
      }),
    );

    expect(rejected.outbox).toEqual([]);
  });

  it("requests a full snapshot on a sequence gap without applying the out-of-order delta", async () => {
    await replica.applySnapshot(snapshot());
    const gap = AnnotationDeltaMessageSchema.parse({
      type: "annotation.delta.v2",
      protocolVersion: 1,
      ...context,
      pageKey,
      fromAnnotationSeq: 2,
      toAnnotationSeq: 3,
      operations: [committed({ sequence: 3 })],
    });

    const result = await replica.applyDelta(gap);
    expect(result.kind).toBe("SNAPSHOT_REQUIRED");
    expect(result.record.mode).toBe("RECOVERING");
    expect(result.record.confirmedSnapshot?.annotationSeq).toBe(0);
    expect(result.record.confirmedSnapshot?.strokes).toEqual([]);
  });

  it("keeps drafts and confirmed state isolated by page key", async () => {
    await replica.applySnapshot(snapshot());
    await replica.applySnapshot(snapshot({ key: otherPageKey }));
    await replica.enqueueFinalOperation({
      roomId,
      pageKey,
      clientOpId,
      operation: createOperation,
      localDraft: draft,
    });
    await replica.enqueueFinalOperation({
      roomId,
      pageKey: otherPageKey,
      clientOpId: secondClientOpId,
      operation: {
        type: "stroke.create",
        stroke: {
          ...draft,
          strokeId: "018f8f8e-4b5c-7d6e-8f90-123456789d07",
        },
      },
      localDraft: {
        ...draft,
        strokeId: "018f8f8e-4b5c-7d6e-8f90-123456789d07",
      },
    });

    const first = await replica.load(roomId, pageKey);
    const second = await replica.load(roomId, otherPageKey);
    expect(first.localDrafts.map((item) => item.clientOpId)).toEqual([clientOpId]);
    expect(second.localDrafts.map((item) => item.clientOpId)).toEqual([secondClientOpId]);

    await replica.applyCommitted(committed());
    expect((await replica.load(roomId, pageKey)).localDrafts).toEqual([]);
    expect((await replica.load(roomId, otherPageKey)).localDrafts).toHaveLength(1);
  });

  it("never exposes or replays one account's drafts from another account", async () => {
    await replica.applySnapshot(snapshot());
    await replica.enqueueFinalOperation({
      roomId,
      pageKey,
      clientOpId,
      operation: createOperation,
      localDraft: draft,
    });

    const otherAccount = new AnnotationReplica({
      area,
      profileId: DEFAULT_SERVER_PROFILE_ID,
      userId: otherUserId,
      now: () => now + 1,
    });
    await otherAccount.applySnapshot(snapshot());

    expect(await otherAccount.getRetryableOperations(roomId, pageKey)).toEqual([]);
    expect((await otherAccount.load(roomId, pageKey)).localDrafts).toEqual([]);
    expect((await replica.load(roomId, pageKey)).localDrafts).toHaveLength(1);
    expect(
      area.values.has(
        annotationReplicaStorageKey(DEFAULT_SERVER_PROFILE_ID, actorUserId, roomId, pageKey),
      ),
    ).toBe(true);
    expect(
      area.values.has(
        annotationReplicaStorageKey(DEFAULT_SERVER_PROFILE_ID, otherUserId, roomId, pageKey),
      ),
    ).toBe(true);
  });

  it("quarantines only the corrupt annotation record and leaves the durable tab replica untouched", async () => {
    const annotationKey = annotationReplicaStorageKey(
      DEFAULT_SERVER_PROFILE_ID,
      actorUserId,
      roomId,
      pageKey,
    );
    const durableTabKey = `syncaction.replica.v1.${roomId}`;
    const durableTabReplica = {
      schemaVersion: 1,
      roomId,
      mode: "SYNCED",
      sentinel: "must-survive",
    };
    area.values.set(annotationKey, {
      schemaVersion: 1,
      roomId,
      pageKey,
      confirmedSnapshot: "corrupt",
    });
    area.values.set(durableTabKey, durableTabReplica);

    const quarantined = await replica.load(roomId, pageKey);
    expect(quarantined.mode).toBe("QUARANTINED");
    expect(quarantined.quarantineReason).toBe("CORRUPT_ANNOTATION_REPLICA");
    expect(area.values.get(durableTabKey)).toEqual(durableTabReplica);
    expect(area.writes.every((write) => write.key !== durableTabKey)).toBe(true);
  });

  it("batches multi-operation deltas with mixed create, lock, unlock, delete, outbox, and rejected-draft reconciliation", async () => {
    const strokeAId = "018f8f8e-4b5c-7d6e-8f90-123456789e01";
    const strokeBId = "018f8f8e-4b5c-7d6e-8f90-123456789e02";
    const strokeCId = "018f8f8e-4b5c-7d6e-8f90-123456789e03";
    const strokeDId = "018f8f8e-4b5c-7d6e-8f90-123456789e04";
    const strokeEId = "018f8f8e-4b5c-7d6e-8f90-123456789e05";

    const createCOpId = "018f8f8e-4b5c-7d6e-8f90-123456789f01";
    const createDOpId = "018f8f8e-4b5c-7d6e-8f90-123456789f02";
    const lockAOpId = "018f8f8e-4b5c-7d6e-8f90-123456789f03";
    const unlockAOpId = "018f8f8e-4b5c-7d6e-8f90-123456789f04";
    const lockCOpId = "018f8f8e-4b5c-7d6e-8f90-123456789f05";
    const deleteBOpId = "018f8f8e-4b5c-7d6e-8f90-123456789f06";
    const unrelatedOpId = "018f8f8e-4b5c-7d6e-8f90-123456789f07";

    const draftA = AnnotationStrokeDraftSchema.parse({ ...draft, strokeId: strokeAId });
    const draftB = AnnotationStrokeDraftSchema.parse({ ...draft, strokeId: strokeBId });
    const draftC = AnnotationStrokeDraftSchema.parse({ ...draft, strokeId: strokeCId });
    const draftD = AnnotationStrokeDraftSchema.parse({ ...draft, strokeId: strokeDId });
    const draftE = AnnotationStrokeDraftSchema.parse({ ...draft, strokeId: strokeEId });

    await replica.applySnapshot(
      AnnotationSnapshotMessageSchema.parse({
        type: "annotation.snapshot.v2",
        protocolVersion: 1,
        ...context,
        pageKey,
        annotationSeq: 1,
        strokes: [
          {
            ...draftA,
            authorUserId: actorUserId,
            lockedAtServerMs: null,
            version: 1,
            createdAtServerMs: now,
            deletedAtServerMs: null,
          },
          {
            ...draftB,
            authorUserId: otherUserId,
            lockedAtServerMs: null,
            version: 1,
            createdAtServerMs: now,
            deletedAtServerMs: null,
          },
        ],
      }),
    );

    await replica.enqueueFinalOperation({
      roomId,
      pageKey,
      clientOpId: createCOpId,
      operation: { type: "stroke.create", stroke: draftC },
      localDraft: draftC,
    });
    await replica.enqueueFinalOperation({
      roomId,
      pageKey,
      clientOpId: createDOpId,
      operation: { type: "stroke.create", stroke: draftD },
      localDraft: draftD,
    });
    await replica.enqueueFinalOperation({
      roomId,
      pageKey,
      clientOpId: deleteBOpId,
      operation: { type: "stroke.delete", items: [{ strokeId: strokeBId, expectedVersion: 1 }] },
      frameKey: "top",
    });
    await replica.enqueueFinalOperation({
      roomId,
      pageKey,
      clientOpId: unrelatedOpId,
      operation: { type: "stroke.create", stroke: draftE },
      localDraft: draftE,
    });

    const delta = AnnotationDeltaMessageSchema.parse({
      type: "annotation.delta.v2",
      protocolVersion: 1,
      ...context,
      pageKey,
      fromAnnotationSeq: 1,
      toAnnotationSeq: 7,
      operations: [
        AnnotationCommittedOperationSchema.parse({
          type: "annotation.committed.v2",
          protocolVersion: 1,
          clientOpId: createCOpId,
          roomId,
          pageKey,
          annotationSeq: 2,
          actorUserId,
          operation: { type: "stroke.create", stroke: draftC },
          results: [{ strokeId: strokeCId, accepted: true, code: null, version: 1 }],
          createdAtServerMs: now + 20,
        }),
        AnnotationCommittedOperationSchema.parse({
          type: "annotation.committed.v2",
          protocolVersion: 1,
          clientOpId: createDOpId,
          roomId,
          pageKey,
          annotationSeq: 3,
          actorUserId,
          operation: { type: "stroke.create", stroke: draftD },
          results: [
            {
              strokeId: strokeDId,
              accepted: false,
              code: "STROKE_PERMISSION_DENIED",
              version: null,
            },
          ],
          createdAtServerMs: now + 30,
        }),
        AnnotationCommittedOperationSchema.parse({
          type: "annotation.committed.v2",
          protocolVersion: 1,
          clientOpId: lockAOpId,
          roomId,
          pageKey,
          annotationSeq: 4,
          actorUserId,
          operation: { type: "stroke.lock", items: [{ strokeId: strokeAId, expectedVersion: 1 }] },
          results: [{ strokeId: strokeAId, accepted: true, code: null, version: 2 }],
          createdAtServerMs: now + 40,
        }),
        AnnotationCommittedOperationSchema.parse({
          type: "annotation.committed.v2",
          protocolVersion: 1,
          clientOpId: unlockAOpId,
          roomId,
          pageKey,
          annotationSeq: 5,
          actorUserId,
          operation: {
            type: "stroke.unlock",
            items: [{ strokeId: strokeAId, expectedVersion: 2 }],
          },
          results: [{ strokeId: strokeAId, accepted: true, code: null, version: 3 }],
          createdAtServerMs: now + 50,
        }),
        AnnotationCommittedOperationSchema.parse({
          type: "annotation.committed.v2",
          protocolVersion: 1,
          clientOpId: lockCOpId,
          roomId,
          pageKey,
          annotationSeq: 6,
          actorUserId,
          operation: { type: "stroke.lock", items: [{ strokeId: strokeCId, expectedVersion: 1 }] },
          results: [{ strokeId: strokeCId, accepted: true, code: null, version: 2 }],
          createdAtServerMs: now + 60,
        }),
        AnnotationCommittedOperationSchema.parse({
          type: "annotation.committed.v2",
          protocolVersion: 1,
          clientOpId: deleteBOpId,
          roomId,
          pageKey,
          annotationSeq: 7,
          actorUserId,
          operation: {
            type: "stroke.delete",
            items: [{ strokeId: strokeBId, expectedVersion: 1 }],
          },
          results: [{ strokeId: strokeBId, accepted: true, code: null, version: 2 }],
          createdAtServerMs: now + 70,
        }),
      ],
    });

    const result = await replica.applyDelta(delta);

    expect(result.kind).toBe("APPLIED");
    expect(result.record.mode).toBe("SYNCED");
    expect(result.record.confirmedSnapshot?.annotationSeq).toBe(7);
    expect(result.record.confirmedSnapshot?.strokes.map((s) => s.strokeId)).toEqual([
      strokeAId,
      strokeCId,
    ]);
    expect(result.record.confirmedSnapshot?.strokes[0]).toMatchObject({
      strokeId: strokeAId,
      version: 3,
      lockedAtServerMs: null,
    });
    expect(result.record.confirmedSnapshot?.strokes[1]).toMatchObject({
      strokeId: strokeCId,
      version: 2,
      lockedAtServerMs: now + 60,
    });
    expect(result.record.outbox.map((item) => item.clientOpId)).toEqual([unrelatedOpId]);
    expect(result.record.localDrafts).toEqual([
      {
        clientOpId: createDOpId,
        draft: draftD,
        status: "ERROR",
        errorCode: "STROKE_PERMISSION_DENIED",
      },
      {
        clientOpId: unrelatedOpId,
        draft: draftE,
        status: "PENDING",
        errorCode: null,
      },
    ]);
    expect(await replica.load(roomId, pageKey)).toEqual(result.record);
  });

  it("validates the replica record once per applyDelta and applyCommitted write", async () => {
    const uuidFor = (index: number) =>
      `018f8f8e-4b5c-7d6e-8f90-${index.toString(16).padStart(12, "0")}`;
    const initialStrokes = Array.from({ length: 100 }, (_, i) => ({
      ...draft,
      strokeId: uuidFor(i + 1),
      authorUserId: actorUserId,
      lockedAtServerMs: null,
      version: 1,
      createdAtServerMs: now,
      deletedAtServerMs: null,
    }));

    await replica.applySnapshot(
      AnnotationSnapshotMessageSchema.parse({
        type: "annotation.snapshot.v2",
        protocolVersion: 1,
        ...context,
        pageKey,
        annotationSeq: 1,
        strokes: initialStrokes,
      }),
    );

    const deltaOperations = Array.from({ length: 50 }, (_, i) => {
      const seq = i + 2;
      const newStrokeId = uuidFor(101 + i);
      const newDraft = AnnotationStrokeDraftSchema.parse({ ...draft, strokeId: newStrokeId });
      return AnnotationCommittedOperationSchema.parse({
        type: "annotation.committed.v2",
        protocolVersion: 1,
        clientOpId: uuidFor(10_000 + i),
        roomId,
        pageKey,
        annotationSeq: seq,
        actorUserId,
        operation: { type: "stroke.create", stroke: newDraft },
        results: [{ strokeId: newStrokeId, accepted: true, code: null, version: 1 }],
        createdAtServerMs: now + seq,
      });
    });

    const delta = AnnotationDeltaMessageSchema.parse({
      type: "annotation.delta.v2",
      protocolVersion: 1,
      ...context,
      pageKey,
      fromAnnotationSeq: 1,
      toAnnotationSeq: 51,
      operations: deltaOperations,
    });

    const parseSpy = vi.spyOn(AnnotationReplicaRecordSchema, "parse");
    try {
      const deltaResult = await replica.applyDelta(delta);
      expect(deltaResult.kind).toBe("APPLIED");
      expect(deltaResult.record.confirmedSnapshot?.annotationSeq).toBe(51);
      expect(deltaResult.record.confirmedSnapshot?.strokes).toHaveLength(150);
      expect(parseSpy).toHaveBeenCalledTimes(1);

      parseSpy.mockClear();
      const singleStrokeId = uuidFor(200);
      const singleDraft = AnnotationStrokeDraftSchema.parse({
        ...draft,
        strokeId: singleStrokeId,
      });
      const committedResult = await replica.applyCommitted(
        AnnotationCommittedOperationSchema.parse({
          type: "annotation.committed.v2",
          protocolVersion: 1,
          clientOpId: uuidFor(20_000),
          roomId,
          pageKey,
          annotationSeq: 52,
          actorUserId,
          operation: { type: "stroke.create", stroke: singleDraft },
          results: [{ strokeId: singleStrokeId, accepted: true, code: null, version: 1 }],
          createdAtServerMs: now + 52,
        }),
      );
      expect(committedResult.kind).toBe("APPLIED");
      expect(committedResult.record.confirmedSnapshot?.annotationSeq).toBe(52);
      expect(committedResult.record.confirmedSnapshot?.strokes).toHaveLength(151);
      expect(parseSpy).toHaveBeenCalledTimes(1);
    } finally {
      parseSpy.mockRestore();
    }
  });

  it("does not mutate deeply frozen prior snapshot strokes during applyDelta or applyCommitted", async () => {
    const deepFreeze = <T>(value: T): T => {
      if (value !== null && typeof value === "object") {
        Object.freeze(value);
        for (const child of Object.values(value as Record<string, unknown>)) {
          deepFreeze(child);
        }
      }
      return value;
    };

    const untouchedStrokeId = "018f8f8e-4b5c-7d6e-8f90-123456789f01";
    const lockStrokeId = "018f8f8e-4b5c-7d6e-8f90-123456789f02";
    const deleteStrokeId = "018f8f8e-4b5c-7d6e-8f90-123456789f03";
    const createdStrokeId = "018f8f8e-4b5c-7d6e-8f90-123456789f04";
    const committedStrokeId = "018f8f8e-4b5c-7d6e-8f90-123456789f05";

    const makeStroke = (id: string) => ({
      ...draft,
      strokeId: id,
      authorUserId: actorUserId,
      lockedAtServerMs: null,
      version: 1,
      createdAtServerMs: now,
      deletedAtServerMs: null,
    });

    await replica.applySnapshot(
      AnnotationSnapshotMessageSchema.parse({
        type: "annotation.snapshot.v2",
        protocolVersion: 1,
        ...context,
        pageKey,
        annotationSeq: 1,
        strokes: [
          makeStroke(untouchedStrokeId),
          makeStroke(lockStrokeId),
          makeStroke(deleteStrokeId),
        ],
      }),
    );

    const originalSafeParse = AnnotationReplicaRecordSchema.safeParse.bind(
      AnnotationReplicaRecordSchema,
    );
    const frozenRecords: unknown[] = [];
    const safeParseSpy = vi
      .spyOn(AnnotationReplicaRecordSchema, "safeParse")
      .mockImplementation((input) => {
        const parsed = originalSafeParse(input);
        if (parsed.success) {
          deepFreeze(parsed.data);
          frozenRecords.push(parsed.data);
        }
        return parsed;
      });

    try {
      const createdDraft = AnnotationStrokeDraftSchema.parse({
        ...draft,
        strokeId: createdStrokeId,
      });
      const delta = AnnotationDeltaMessageSchema.parse({
        type: "annotation.delta.v2",
        protocolVersion: 1,
        ...context,
        pageKey,
        fromAnnotationSeq: 1,
        toAnnotationSeq: 5,
        operations: [
          AnnotationCommittedOperationSchema.parse({
            type: "annotation.committed.v2",
            protocolVersion: 1,
            clientOpId: "018f8f8e-4b5c-7d6e-8f90-123456789f11",
            roomId,
            pageKey,
            annotationSeq: 2,
            actorUserId,
            operation: { type: "stroke.create", stroke: createdDraft },
            results: [{ strokeId: createdStrokeId, accepted: true, code: null, version: 1 }],
            createdAtServerMs: now + 10,
          }),
          AnnotationCommittedOperationSchema.parse({
            type: "annotation.committed.v2",
            protocolVersion: 1,
            clientOpId: "018f8f8e-4b5c-7d6e-8f90-123456789f12",
            roomId,
            pageKey,
            annotationSeq: 3,
            actorUserId,
            operation: {
              type: "stroke.lock",
              items: [{ strokeId: lockStrokeId, expectedVersion: 1 }],
            },
            results: [{ strokeId: lockStrokeId, accepted: true, code: null, version: 2 }],
            createdAtServerMs: now + 20,
          }),
          AnnotationCommittedOperationSchema.parse({
            type: "annotation.committed.v2",
            protocolVersion: 1,
            clientOpId: "018f8f8e-4b5c-7d6e-8f90-123456789f13",
            roomId,
            pageKey,
            annotationSeq: 4,
            actorUserId,
            operation: {
              type: "stroke.unlock",
              items: [{ strokeId: lockStrokeId, expectedVersion: 2 }],
            },
            results: [{ strokeId: lockStrokeId, accepted: true, code: null, version: 3 }],
            createdAtServerMs: now + 30,
          }),
          AnnotationCommittedOperationSchema.parse({
            type: "annotation.committed.v2",
            protocolVersion: 1,
            clientOpId: "018f8f8e-4b5c-7d6e-8f90-123456789f14",
            roomId,
            pageKey,
            annotationSeq: 5,
            actorUserId,
            operation: {
              type: "stroke.delete",
              items: [{ strokeId: deleteStrokeId, expectedVersion: 1 }],
            },
            results: [{ strokeId: deleteStrokeId, accepted: true, code: null, version: 2 }],
            createdAtServerMs: now + 40,
          }),
        ],
      });

      const deltaResult = await replica.applyDelta(delta);
      expect(deltaResult.kind).toBe("APPLIED");
      expect(deltaResult.record.confirmedSnapshot?.strokes.map((s) => s.strokeId)).toEqual([
        untouchedStrokeId,
        lockStrokeId,
        createdStrokeId,
      ]);

      const committedDraft = AnnotationStrokeDraftSchema.parse({
        ...draft,
        strokeId: committedStrokeId,
      });
      const committedResult = await replica.applyCommitted(
        AnnotationCommittedOperationSchema.parse({
          type: "annotation.committed.v2",
          protocolVersion: 1,
          clientOpId: "018f8f8e-4b5c-7d6e-8f90-123456789f15",
          roomId,
          pageKey,
          annotationSeq: 6,
          actorUserId,
          operation: { type: "stroke.create", stroke: committedDraft },
          results: [{ strokeId: committedStrokeId, accepted: true, code: null, version: 1 }],
          createdAtServerMs: now + 50,
        }),
      );
      expect(committedResult.kind).toBe("APPLIED");
      expect(committedResult.record.confirmedSnapshot?.strokes.map((s) => s.strokeId)).toEqual([
        untouchedStrokeId,
        lockStrokeId,
        createdStrokeId,
        committedStrokeId,
      ]);

      const lockCommittedResult = await replica.applyCommitted(
        AnnotationCommittedOperationSchema.parse({
          type: "annotation.committed.v2",
          protocolVersion: 1,
          clientOpId: "018f8f8e-4b5c-7d6e-8f90-123456789f16",
          roomId,
          pageKey,
          annotationSeq: 7,
          actorUserId,
          operation: {
            type: "stroke.lock",
            items: [{ strokeId: untouchedStrokeId, expectedVersion: 1 }],
          },
          results: [{ strokeId: untouchedStrokeId, accepted: true, code: null, version: 2 }],
          createdAtServerMs: now + 60,
        }),
      );
      expect(lockCommittedResult.kind).toBe("APPLIED");
      expect(lockCommittedResult.record.confirmedSnapshot?.strokes[0]).toMatchObject({
        strokeId: untouchedStrokeId,
        version: 2,
        lockedAtServerMs: now + 60,
      });

      expect(frozenRecords).toHaveLength(3);
      expect(Object.isFrozen(frozenRecords[0])).toBe(true);
    } finally {
      safeParseSpy.mockRestore();
    }
  });
});
