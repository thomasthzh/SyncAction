import {
  ClientOperationEnvelopeSchema,
  DanmakuSendSchema,
  MediaCommandSchema,
  MediaHeartbeatSchema,
  OperationAckSchema,
  PointerFrameSchema,
  PointerLeaseAckSchema,
  PointerLeaseUpdateSchema,
  PresenceAckSchema,
  PresenceUpdateV2Schema,
  RoomSyncRequestSchema,
  StrokePreviewClearSchema,
  StrokePreviewUpdateSchema,
  type CommittedOperation,
  type DanmakuAck,
  type DanmakuEventMessage,
  type MediaCommandAck,
  type MediaGroupsSnapshotMessage,
  type MediaHeartbeatAck,
  type OperationAck,
  type PointerFrameEvent,
  type PointerLeaseAck,
  type PointerLeaseClear,
  type PointerLeaseEvent,
  type PointerLeaseSnapshot,
  type PresenceAck,
  type PresenceDeltaMessage,
  type PresenceSnapshotV2Message,
  type RoomDeltaMessage,
  type RoomSnapshotMessage,
  type StrokePreviewClearMessage,
  type StrokePreviewEventMessage,
} from "@syncaction/protocol";
import { io, type Socket } from "socket.io-client";
import type { z } from "zod";

export class AckRejectedError extends Error {
  public readonly code: string;
  public readonly ack: Record<string, unknown>;

  public constructor(code: string, ack: Record<string, unknown>) {
    super(code);
    this.code = code;
    this.ack = ack;
  }
}

export interface SlimSocketHandlers {
  onConnectState(connected: boolean, generation: number): void;
  onAuthError(code: string, generation: number): void;
  onOpCommitted(op: CommittedOperation, generation: number): void;
  onMediaGroups(snapshot: MediaGroupsSnapshotMessage, generation: number): void;
  onPresenceSnapshot(snapshot: PresenceSnapshotV2Message, generation: number): void;
  onPresenceDelta(delta: PresenceDeltaMessage, generation: number): void;
  onDanmaku(event: DanmakuEventMessage, generation: number): void;
  onPointerLeaseSnapshot(snapshot: PointerLeaseSnapshot, generation: number): void;
  onPointerLeaseEvent(event: PointerLeaseEvent, generation: number): void;
  onPointerLeaseClear(clear: PointerLeaseClear, generation: number): void;
  onPointerFrame(frame: PointerFrameEvent, generation: number): void;
  onStrokePreview(event: StrokePreviewEventMessage, generation: number): void;
  onStrokePreviewClear(clear: StrokePreviewClearMessage, generation: number): void;
}

/**
 * Pure v2 Socket.IO transport (socket.io@4.8.3, auth.realtimeProtocolVersion: 2,
 * message protocolVersion: 1). Parses every outbound payload through @syncaction/protocol
 * `.strict()` Zod schemas before emitting and rejects both `sync.error` and `accepted: false`.
 */
export class SlimSocketClient {
  #socket: Socket | null = null;
  #generation = 0;
  readonly #handlers: SlimSocketHandlers;

  public constructor(handlers: SlimSocketHandlers) {
    this.#handlers = handlers;
  }

  public get connected(): boolean {
    return this.#socket?.connected ?? false;
  }

  public get generation(): number {
    return this.#generation;
  }

  public connect(serverOrigin: string, accessToken: string): number {
    this.disconnect();
    const gen = ++this.#generation;
    const socket = io(serverOrigin, {
      transports: ["websocket", "polling"],
      auth: {
        accessToken,
        realtimeProtocolVersion: 2,
      },
      reconnection: true,
      reconnectionDelay: 1_500,
      reconnectionDelayMax: 8_000,
    });

    let hasConnectedOnce = false;
    let currentGen = gen;
    socket.on("connect", () => {
      if (hasConnectedOnce) {
        currentGen = ++this.#generation;
      }
      hasConnectedOnce = true;
      this.#handlers.onConnectState(true, currentGen);
    });
    socket.on("disconnect", () => this.#handlers.onConnectState(false, currentGen));
    socket.on("connect_error", (err: Error) => {
      if (err.message.includes("SYNC_AUTH_REQUIRED") || err.message.includes("SESSION_INVALID")) {
        this.#handlers.onAuthError(err.message, currentGen);
      }
    });
    socket.on("op.committed", (op: CommittedOperation) =>
      this.#handlers.onOpCommitted(op, currentGen),
    );
    socket.on("media.groups.snapshot", (snapshot: MediaGroupsSnapshotMessage) =>
      this.#handlers.onMediaGroups(snapshot, currentGen),
    );
    socket.on("presence.snapshot.v2", (snapshot: PresenceSnapshotV2Message) =>
      this.#handlers.onPresenceSnapshot(snapshot, currentGen),
    );
    socket.on("presence.delta.v2", (delta: PresenceDeltaMessage) =>
      this.#handlers.onPresenceDelta(delta, currentGen),
    );
    socket.on("danmaku.event", (event: DanmakuEventMessage) =>
      this.#handlers.onDanmaku(event, currentGen),
    );
    socket.on("pointer.lease.snapshot", (s: PointerLeaseSnapshot) =>
      this.#handlers.onPointerLeaseSnapshot(s, currentGen),
    );
    socket.on("pointer.lease.event", (e: PointerLeaseEvent) =>
      this.#handlers.onPointerLeaseEvent(e, currentGen),
    );
    socket.on("pointer.lease.clear", (c: PointerLeaseClear) =>
      this.#handlers.onPointerLeaseClear(c, currentGen),
    );
    socket.on("pointer.frame", (f: PointerFrameEvent) =>
      this.#handlers.onPointerFrame(f, currentGen),
    );
    socket.on("stroke.preview.event", (e: StrokePreviewEventMessage) =>
      this.#handlers.onStrokePreview(e, currentGen),
    );
    socket.on("stroke.preview.clear", (c: StrokePreviewClearMessage) =>
      this.#handlers.onStrokePreviewClear(c, currentGen),
    );

    this.#socket = socket;
    return gen;
  }

  public disconnect(): void {
    this.#generation += 1;
    if (this.#socket !== null) {
      this.#socket.removeAllListeners();
      this.#socket.disconnect();
      this.#socket = null;
      this.#handlers.onConnectState(false, this.#generation);
    }
  }

  public async syncRoom(
    request: z.input<typeof RoomSyncRequestSchema>,
  ): Promise<RoomSnapshotMessage | RoomDeltaMessage> {
    const parsed = RoomSyncRequestSchema.parse(request);
    return this.#emitWithAck<RoomSnapshotMessage | RoomDeltaMessage>("room.sync", parsed);
  }

  public async submitOperation(
    envelope: z.input<typeof ClientOperationEnvelopeSchema>,
  ): Promise<OperationAck> {
    const parsed = ClientOperationEnvelopeSchema.parse(envelope);
    const raw = await this.#emitWithAck<unknown>("operation.submit", parsed);
    const ack = OperationAckSchema.parse(raw);
    if (ack.clientOpId !== parsed.clientOpId) {
      throw new AckRejectedError(
        "ACK_CORRELATION_MISMATCH",
        ack as unknown as Record<string, unknown>,
      );
    }
    return ack;
  }

  public async sendPresenceUpdate(
    update: z.input<typeof PresenceUpdateV2Schema>,
  ): Promise<PresenceAck> {
    const parsed = PresenceUpdateV2Schema.parse(update);
    const raw = await this.#emitWithAck<unknown>("presence.update.v2", parsed);
    return PresenceAckSchema.parse(raw);
  }

  public async sendMediaCommand(
    command: z.input<typeof MediaCommandSchema>,
  ): Promise<MediaCommandAck> {
    const parsed = MediaCommandSchema.parse(command);
    return this.#emitWithAck<MediaCommandAck>("media.command", parsed);
  }

  public async sendMediaHeartbeat(
    heartbeat: z.input<typeof MediaHeartbeatSchema>,
  ): Promise<MediaHeartbeatAck> {
    const parsed = MediaHeartbeatSchema.parse(heartbeat);
    return this.#emitWithAck<MediaHeartbeatAck>("media.heartbeat", parsed);
  }

  public async sendDanmaku(payload: z.input<typeof DanmakuSendSchema>): Promise<DanmakuAck> {
    const parsed = DanmakuSendSchema.parse(payload);
    return this.#emitWithAck<DanmakuAck>("danmaku.send", parsed);
  }

  public async sendPointerLease(
    lease: z.input<typeof PointerLeaseUpdateSchema>,
  ): Promise<PointerLeaseAck> {
    const parsed = PointerLeaseUpdateSchema.parse(lease);
    const raw = await this.#emitWithAck<unknown>("pointer.lease", parsed);
    return PointerLeaseAckSchema.parse(raw);
  }

  public sendPointerFrame(frame: z.input<typeof PointerFrameSchema>): void {
    if (this.#socket?.connected) {
      const parsed = PointerFrameSchema.parse(frame);
      this.#socket.emit("pointer.frame", parsed);
    }
  }

  public sendStrokePreview(update: z.input<typeof StrokePreviewUpdateSchema>): void {
    if (this.#socket?.connected) {
      const parsed = StrokePreviewUpdateSchema.parse(update);
      this.#socket.emit("stroke.preview.update", parsed);
    }
  }

  public sendStrokePreviewClear(clear: z.input<typeof StrokePreviewClearSchema>): void {
    if (this.#socket?.connected) {
      const parsed = StrokePreviewClearSchema.parse(clear);
      this.#socket.emit("stroke.preview.clear", parsed);
    }
  }

  async #emitWithAck<T>(event: string, payload: unknown, timeoutMs = 8_000): Promise<T> {
    const socket = this.#socket;
    if (socket === null || !socket.connected) {
      throw new Error("SOCKET_DISCONNECTED");
    }
    let response: unknown;
    try {
      response = await socket.timeout(timeoutMs).emitWithAck(event, payload);
    } catch {
      throw new Error(`${event}_TIMEOUT`);
    }

    if (typeof response === "object" && response !== null) {
      const rec = response as Record<string, unknown>;
      if (rec.type === "sync.error") {
        throw new AckRejectedError(typeof rec.code === "string" ? rec.code : "SYNC_ERROR", rec);
      }
      if ("accepted" in rec && rec.accepted === false) {
        throw new AckRejectedError(typeof rec.code === "string" ? rec.code : "REJECTED", rec);
      }
    }
    return response as T;
  }
}
