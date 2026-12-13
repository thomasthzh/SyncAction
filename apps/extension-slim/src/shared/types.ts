import type {
  DanmakuEventMessage,
  DocumentRevision,
  DurableOperationSchema,
  LogicalTabSnapshot,
  MediaObservedState,
  MediaProvider,
  MediaTarget,
  PlaybackGroupSnapshot,
} from "@syncaction/protocol";
import type { z } from "zod";

export type { PlaybackGroupSnapshot };
export type DurableOperationInput = z.input<typeof DurableOperationSchema>;

export interface SlimAccount {
  id: string;
  username: string;
  displayName: string;
}

/** Internal SW-only session with tokens — NEVER projected to Sidepanel or Page scripts. */
export interface SlimSession {
  serverOrigin: string;
  deviceId: string;
  accessToken: string;
  refreshToken: string;
  account: SlimAccount;
}

/** Token-free session projection safe for Sidepanel UI. */
export interface PublicSessionView {
  serverOrigin: string;
  deviceId: string;
  account: SlimAccount;
}

export interface SlimRoomSummary {
  id: string;
  name: string;
  role: string;
  visibility?: string;
  memberCount?: number;
}

export interface SlimPresencePeer {
  userId: string;
  displayName: string;
  deviceId: string;
  logicalTabId: string | null;
}

/**
 * Single prioritized status banner (never 8 stacked banners).
 * Priority: UNPLAYABLE > AUTOPLAY_BLOCKED > LEADER_OFFLINE > BEHIND_OR_DIFFERENT_PART > LOCAL_PAUSED > RECONNECTING > ERROR
 */
export type StageNotice =
  | { kind: "UNPLAYABLE"; text: string; logicalTabId?: string }
  | { kind: "AUTOPLAY_BLOCKED"; text: string; logicalTabId?: string }
  | { kind: "LEADER_OFFLINE"; text: string; groupId: string }
  | { kind: "BEHIND_OR_DIFFERENT_PART"; text: string; logicalTabId: string }
  | { kind: "LOCAL_PAUSED"; text: string; groupId: string }
  | { kind: "RECONNECTING"; text: string }
  | { kind: "ERROR"; text: string };

export interface SlimState {
  /** Unique per-BackgroundStore instance ID so Sidepanel resets stateRevision after MV3 SW restart. */
  storeInstanceId: string;
  /** Monotonic state revision so Sidepanel always drops stale async command replies. */
  stateRevision: number;
  serverOrigin: string;
  connected: boolean;
  reconnecting: boolean;
  session: PublicSessionView | null;
  rooms: SlimRoomSummary[];
  activeRoomId: string | null;
  roomEpoch: number;
  serverSeq: number;
  tabs: LogicalTabSnapshot[];
  order: string[];
  mediaGroups: PlaybackGroupSnapshot[];
  /** Currently bound logicalTabId for the user's active browser tab, if any. */
  activeLogicalTabId: string | null;
  /** Only a fresh, compatible player observation may confirm this playback target. */
  localMediaSyncedTargetKey: string | null;
  peers: SlimPresencePeer[];
  recentDanmaku: DanmakuEventMessage[];
  activeTabUrl: string | null;
  activeTabId: number | null;
  activeTabTitle: string | null;
  localPausedByUser: boolean;
  autoplayBlocked: boolean;
  useLocalTabGroup: boolean;
  notice: StageNotice | null;
  busy: boolean;
}

export type SlimCommand =
  | { type: "GET_STATE" }
  | { type: "SET_SERVER"; serverOrigin: string }
  | { type: "LOGIN_PASSWORD"; username: string; password: string; expectedServerOrigin?: string }
  | { type: "LOGIN_KEY"; activationKey: string; expectedServerOrigin?: string }
  | { type: "LOGOUT" }
  | { type: "REFRESH_ROOMS" }
  | { type: "CREATE_ROOM"; name: string }
  | { type: "JOIN_ROOM"; roomId: string }
  | { type: "ENTER_ROOM"; roomId: string }
  | { type: "LEAVE_ROOM_VIEW" }
  | { type: "SHARE_ACTIVE_TAB"; tabId?: number; url?: string; expectedRoomId?: string }
  | { type: "OPEN_SHARED_TAB"; logicalTabId: string }
  | { type: "CLOSE_SHARED_TAB"; logicalTabId: string }
  | { type: "START_WATCHING_ACTIVE_TAB"; tabId?: number; url?: string; expectedRoomId?: string }
  | { type: "JOIN_PLAYBACK_GROUP"; groupId: string; expectedLogicalTabId?: string }
  | { type: "LEAVE_PLAYBACK_GROUP"; groupId: string }
  | { type: "CLOSE_PLAYBACK_GROUP"; groupId: string }
  | { type: "TRANSFER_LEADER"; groupId: string; targetUserId: string; targetDeviceId: string }
  | { type: "TAKEOVER_LEADER"; groupId: string }
  | { type: "RESUME_FOLLOW_SYNC" }
  | { type: "SEND_DANMAKU"; text: string }
  | { type: "SEND_REACTION"; emoji: string }
  | { type: "TOGGLE_PEN"; tabId?: number; url?: string; expectedRoomId?: string }
  | { type: "TOGGLE_LOCAL_TAB_GROUP" }
  | { type: "CLEAR_NOTICE" };

export type PageToBgMessage =
  | {
      type: "slim.media.state";
      target: MediaTarget;
      observed: MediaObservedState;
      userInitiated: boolean;
      trigger: "pause" | "play" | "seeked" | "ratechange" | "heartbeat" | "source-confirmed";
    }
  | {
      type: "slim.media.unbound";
    }
  | {
      type: "slim.media.autoplay-blocked";
      positionMs: number;
    }
  | {
      type: "slim.media.autoplay-unlocked";
    }
  | {
      type: "slim.page.spa-url";
      url: string;
      title?: string;
    }
  | {
      type: "slim.page.follow-episode";
      logicalTabId: string;
    }
  | {
      type: "slim.danmaku.send";
      text: string;
      documentRevision: DocumentRevision;
    }
  | {
      type: "slim.pointer.ping";
      x: number;
      y: number;
      isMediaRect: boolean;
      documentRevision: DocumentRevision;
      media?: { provider: MediaProvider; mediaKey: string };
      viewportWidth: number;
      viewportHeight: number;
    }
  | {
      type: "slim.pen.stroke";
      previewId: string;
      points: Array<{ x: number; y: number; pressure: number }>;
      rgb: { r: number; g: number; b: number };
      width: number;
      isMediaRect: boolean;
      documentRevision: DocumentRevision;
      media?: { provider: MediaProvider; mediaKey: string };
      layoutWidth: number;
      layoutHeight: number;
    }
  | {
      type: "slim.pen.clear";
      previewId: string;
    };

export type BgToPageMessage =
  | {
      type: "slim.page.init";
      logicalTabId: string;
      documentRevision: DocumentRevision;
      isLeader: boolean;
      playbackGroupId?: string;
      leaderName: string;
      memberCount: number;
      expectedUrl?: string;
    }
  | {
      type: "slim.page.dispose";
    }
  | {
      type: "slim.media.probe";
      logicalTabId: string;
      documentRevision: DocumentRevision;
      expectedUrl?: string;
    }
  | {
      type: "slim.media.sync";
      groupId: string;
      target: MediaTarget;
      leaderObserved: MediaObservedState;
      /** Age of the leader observation at delivery time (monotonic, immune to client wall-clock skew). */
      ageMs: number;
      leaderName: string;
      isGrace: boolean;
    }
  | {
      type: "slim.media.prepare-unlock";
    }
  | {
      type: "slim.hud.episode-prompt";
      leaderName: string;
      logicalTabId: string;
    }
  | {
      type: "slim.danmaku.show";
      text: string;
      senderName: string;
      documentRevision: DocumentRevision;
    }
  | {
      type: "slim.danmaku.toggle-input";
    }
  | {
      type: "slim.pointer.remote";
      key: string;
      displayName: string;
      color: string;
      x: number;
      y: number;
      isMediaRect: boolean;
      documentRevision?: DocumentRevision;
      mediaKey?: string;
    }
  | {
      type: "slim.pointer.clear";
      key: string;
    }
  | {
      type: "slim.pen.toggle";
    }
  | {
      type: "slim.pen.remote";
      previewId: string;
      senderName: string;
      points: Array<{ x: number; y: number; pressure: number }>;
      rgb: { r: number; g: number; b: number };
      width: number;
      isMediaRect: boolean;
      documentRevision?: DocumentRevision;
      mediaKey?: string;
      layoutWidth?: number;
      layoutHeight?: number;
    }
  | {
      type: "slim.pen.remote-clear";
      previewId: string;
    };

export interface PendingUserOp {
  clientOpId: string;
  roomId: string;
  roomEpoch: number;
  baseServerSeq: number;
  operation: DurableOperationInput;
  createdAtMs: number;
}
