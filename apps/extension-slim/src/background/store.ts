import {
  canonicalSharedPageIdentity,
  DurableOperationSchema,
  type CommittedOperation,
  type DanmakuEventMessage,
  type DocumentRevision,
  type LogicalTabSnapshot,
  type MediaGroupsSnapshotMessage,
  type MediaObservedState,
  type MediaProvider,
  type MediaTarget,
  type PlaybackGroupSnapshot,
  type PointerFrameEvent,
  type PointerLeaseClear,
  type PointerLeaseRecord,
  type PresenceDeltaMessage,
  type PresenceSnapshotV2Message,
  type StrokePreviewClearMessage,
  type StrokePreviewEventMessage,
} from "@syncaction/protocol";
import {
  buildMediaPointerAnchor,
  decodeMediaPointerAnchor,
  isReservedMediaPointerAnchor,
} from "../shared/media-anchor.js";
import type {
  BgToPageMessage,
  DurableOperationInput,
  PageToBgMessage,
  PendingUserOp,
  PublicSessionView,
  SlimCommand,
  SlimSession,
  SlimState,
  StageNotice,
} from "../shared/types.js";
import { followsObservation, continuousFollow, MEDIA_SAMPLE_TTL_MS } from "../page/drift.js";
import { assertSafeServerOrigin, SlimApiClient, SlimApiError } from "../wire/http.js";
import { AckRejectedError, SlimSocketClient } from "../wire/socket.js";
import {
  clearSessionSnapshot,
  hardenExtensionStorageAccess,
  loadSessionSnapshot,
  pruneStaleTabBindings,
  saveSessionSnapshot,
} from "./recover.js";
import {
  canonicalBoundDocumentUrl,
  maybeGroupLocalTab,
  sameBoundDocumentUrl,
  TabEchoGuard,
} from "./tabs.js";

const STORAGE_KEY_SESSION = "slim.session";
const STORAGE_KEY_SERVER = "slim.serverOrigin";
const STORAGE_KEY_DEVICE = "slim.deviceId";
const DEFAULT_SERVER_ORIGIN = "https://syncaction.thomasthzh.top";
const PRESENCE_RENEW_MS = 8_500;
const AUTH_RETRY_ALARM = "slim.auth.retry";
const TERMINAL_OP_ERRORS = new Set([
  "OPERATION_REJECTED",
  "ROOM_TAB_LIMIT_REACHED",
  "CLIENT_OP_REUSE",
  "INVALID_SYNC_MESSAGE",
  "FORBIDDEN",
  "ROOM_NOT_FOUND",
]);

function toPublicSession(s: SlimSession | null): PublicSessionView | null {
  return s === null
    ? null
    : { serverOrigin: s.serverOrigin, deviceId: s.deviceId, account: s.account };
}

function truncateCodePoints(text: string, max: number): string {
  return [...text].slice(0, max).join("");
}

export class BackgroundStore {
  #session: SlimSession | null = null;
  #sessionGeneration = 0;
  #roomTransitionGen = 0;
  #busyCount = 0;
  #state: SlimState = {
    storeInstanceId: crypto.randomUUID(),
    stateRevision: 0,
    serverOrigin: DEFAULT_SERVER_ORIGIN,
    connected: false,
    reconnecting: false,
    session: null,
    rooms: [],
    activeRoomId: null,
    roomEpoch: 0,
    serverSeq: 0,
    tabs: [],
    order: [],
    mediaGroups: [],
    activeLogicalTabId: null,
    localMediaSyncedTargetKey: null,
    peers: [],
    recentDanmaku: [],
    activeTabUrl: null,
    activeTabId: null,
    activeTabTitle: null,
    localPausedByUser: false,
    autoplayBlocked: false,
    useLocalTabGroup: false,
    notice: null,
    busy: false,
  };

  #api = new SlimApiClient(DEFAULT_SERVER_ORIGIN);
  #socket: SlimSocketClient;
  #echoGuard = new TabEchoGuard();
  #localTabToLogical = new Map<number, string>();
  #boundTabExpectedUrl = new Map<number, string>();
  #restoredLeaderLogicalTabIds = new Set<string>();
  #mediaGroupsConnGen: number | null = null;
  #authRetryTimer: ReturnType<typeof setTimeout> | null = null;
  #authRetryAttempt = 0;
  #pendingOps: PendingUserOp[] = [];
  #hasConfirmedSnapshot = false;
  #presenceSeq = 0;
  #presenceTimer: ReturnType<typeof setInterval> | null = null;
  #clockAnchorServerMs: number | null = null;
  #clockAnchorPerfMs: number | null = null;
  #syncTask: Promise<void> | null = null;
  #queuedSync: { roomId: string; isFirstJoinOrWake: boolean } | null = null;
  #syncBuffer: CommittedOperation[] | null = null;
  #refreshTask: Promise<SlimSession | null> | null = null;
  #readyPromise: Promise<void> | null = null;
  #listeners = new Set<(state: SlimState) => void>();
  #confirmationExpiry: ReturnType<typeof setTimeout> | null = null;
  #lastMediaObserved = new Map<number, { target: MediaTarget; observed: MediaObservedState }>();
  #remoteLeases = new Map<string, PointerLeaseRecord>();
  #myPointerLease: {
    leaseId: string;
    logicalTabId: string;
    revisionKey: string;
    seq: number;
    localExpiresAt: number;
  } | null = null;
  #leaseInFlight: Promise<void> | null = null;
  #openingTabs = new Map<string, Promise<number>>();
  #spaNavTimers = new Map<number, ReturnType<typeof setTimeout>>();

  public constructor() {
    this.#socket = new SlimSocketClient({
      onConnectState: (connected, gen) => {
        if (gen !== this.#socket.generation) return;
        this.#patch({
          connected,
          reconnecting: !connected && this.#session !== null,
          localMediaSyncedTargetKey: null,
        });
        this.#recomputeNotice();
        if (connected) {
          this.#clearAuthRetry();
          if (this.#state.activeRoomId !== null) {
            void this.#syncActiveRoom(this.#state.activeRoomId, true);
          }
        } else if (!connected) {
          this.#stopPresenceTimer();
          if (this.#mediaGroupsConnGen !== null && this.#session !== null) {
            for (const g of this.#state.mediaGroups) {
              if (g.leaderDeviceId === this.#session.deviceId && g.target != null) {
                this.#restoredLeaderLogicalTabIds.add(g.target.logicalTabId);
              }
            }
          }
          this.#mediaGroupsConnGen = null;
          this.#clockAnchorServerMs = null;
          this.#clockAnchorPerfMs = null;
        }
      },
      onAuthError: (_code, gen) => {
        if (gen !== this.#socket.generation) return;
        this.#triggerAuthRefreshWithRetry(this.#sessionGeneration, gen);
      },
      onOpCommitted: (op, gen) => {
        if (gen !== this.#socket.generation) return;
        if (this.#syncBuffer !== null) {
          this.#syncBuffer.push(op);
          return;
        }
        const needResync = this.#applyCommittedOp(op);
        if (needResync && this.#state.activeRoomId !== null) {
          void this.#syncActiveRoom(this.#state.activeRoomId, false);
        }
      },
      onMediaGroups: (snapshot, gen) => {
        if (gen !== this.#socket.generation) return;
        this.#onMediaGroups(snapshot, gen);
      },
      onPresenceSnapshot: (snapshot, gen) => {
        if (gen !== this.#socket.generation) return;
        this.#onPresenceSnapshot(snapshot);
      },
      onPresenceDelta: (delta, gen) => {
        if (gen !== this.#socket.generation) return;
        this.#onPresenceDelta(delta);
      },
      onDanmaku: (event, gen) => {
        if (gen !== this.#socket.generation) return;
        this.#onDanmaku(event);
      },
      onPointerLeaseSnapshot: (s, gen) => {
        if (gen !== this.#socket.generation) return;
        this.#remoteLeases.clear();
        for (const l of s.leases) this.#remoteLeases.set(l.leaseId, l);
      },
      onPointerLeaseEvent: (e, gen) => {
        if (gen !== this.#socket.generation) return;
        this.#remoteLeases.set(e.lease.leaseId, e.lease);
        if (
          e.lease.deviceId !== this.#session?.deviceId &&
          e.lease.anchor !== null &&
          isReservedMediaPointerAnchor(e.lease.anchor.path)
        ) {
          const decoded = decodeMediaPointerAnchor(e.lease.anchor.path);
          if (decoded === null) return; // Fail-closed: never emit media-anchored pointer without decoded mediaKey
          const tabId = this.#findLocalTabForLogical(e.lease.logicalTabId);
          if (tabId !== null) {
            void chrome.tabs
              .sendMessage(tabId, {
                type: "slim.pointer.remote",
                key: `${e.lease.userId}:${e.lease.deviceId}`,
                displayName: e.lease.displayName,
                color: e.lease.color,
                x: e.lease.anchor.x,
                y: e.lease.anchor.y,
                isMediaRect: true,
                documentRevision: e.lease.documentRevision,
                mediaKey: decoded.mediaKey,
              } satisfies BgToPageMessage)
              .catch(() => undefined);
          }
        }
      },
      onPointerLeaseClear: (c, gen) => {
        if (gen !== this.#socket.generation) return;
        this.#onPointerLeaseClear(c);
      },
      onPointerFrame: (f, gen) => {
        if (gen !== this.#socket.generation) return;
        this.#onPointerFrame(f);
      },
      onStrokePreview: (e, gen) => {
        if (gen !== this.#socket.generation) return;
        this.#onStrokePreview(e);
      },
      onStrokePreviewClear: (c, gen) => {
        if (gen !== this.#socket.generation) return;
        this.#onStrokePreviewClear(c);
      },
    });
  }

  public getState(): SlimState {
    return this.#state;
  }

  public subscribe(listener: (state: SlimState) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  public isBoundTab(tabId: number): boolean {
    return this.#localTabToLogical.has(tabId);
  }

  public handleAlarm(name: string): void {
    if (name !== AUTH_RETRY_ALARM) return;
    if (this.#session === null || this.#socket.connected) {
      this.#clearAuthRetry();
      return;
    }
    this.#triggerAuthRefreshWithRetry(this.#sessionGeneration, this.#socket.generation);
  }

  #clearAuthRetry(): void {
    if (this.#authRetryTimer !== null) {
      clearTimeout(this.#authRetryTimer);
      this.#authRetryTimer = null;
    }
    this.#authRetryAttempt = 0;
    void chrome.alarms?.clear?.(AUTH_RETRY_ALARM)?.catch?.(() => undefined);
  }

  #triggerAuthRefreshWithRetry(snapGen: number, connGen: number): void {
    void this.#refreshSessionSingleFlight().then((refreshed) => {
      if (this.#sessionGeneration !== snapGen) return;
      if (refreshed !== null) {
        this.#clearAuthRetry();
        this.#socket.connect(refreshed.serverOrigin, refreshed.accessToken);
      } else if (
        this.#session !== null &&
        !this.#socket.connected &&
        this.#socket.generation === connGen
      ) {
        // Transient 5xx / network failure: in-memory backoff + MV3 chrome.alarms fallback if SW suspends
        if (this.#authRetryTimer !== null) clearTimeout(this.#authRetryTimer);
        const delayMs = Math.min(30_000, 3_000 * 2 ** Math.min(4, this.#authRetryAttempt));
        this.#authRetryAttempt += 1;
        void chrome.alarms?.create?.(AUTH_RETRY_ALARM, { delayInMinutes: 1 });
        this.#authRetryTimer = setTimeout(() => {
          this.#authRetryTimer = null;
          if (
            this.#sessionGeneration === snapGen &&
            this.#session !== null &&
            !this.#socket.connected &&
            this.#socket.generation === connGen
          ) {
            this.#triggerAuthRefreshWithRetry(snapGen, connGen);
          }
        }, delayMs);
      }
    });
  }

  public ensureReady(): Promise<void> {
    if (this.#readyPromise === null) {
      this.#readyPromise = this.#hydrate().catch((err) => {
        this.#readyPromise = null;
        throw err;
      });
    }
    return this.#readyPromise;
  }

  async #hydrate(): Promise<void> {
    await hardenExtensionStorageAccess();
    const stored = await chrome.storage.local.get([
      STORAGE_KEY_SERVER,
      STORAGE_KEY_SESSION,
      STORAGE_KEY_DEVICE,
    ]);
    const rawSession = (stored[STORAGE_KEY_SESSION] as SlimSession | undefined) ?? null;
    let session: SlimSession | null = null;
    if (rawSession !== null) {
      try {
        const safeSessionOrigin = assertSafeServerOrigin(rawSession.serverOrigin);
        session = { ...rawSession, serverOrigin: safeSessionOrigin };
      } catch {
        // Discard any persisted session pointing at an insecure non-loopback HTTP origin
        await chrome.storage.local.remove(STORAGE_KEY_SESSION);
      }
    }
    let storedOrigin = DEFAULT_SERVER_ORIGIN;
    if (typeof stored[STORAGE_KEY_SERVER] === "string") {
      try {
        storedOrigin = assertSafeServerOrigin(stored[STORAGE_KEY_SERVER]);
      } catch {
        storedOrigin = DEFAULT_SERVER_ORIGIN;
      }
    }
    const serverOrigin = session?.serverOrigin ?? storedOrigin;
    this.#api = new SlimApiClient(serverOrigin);
    this.#session = session;
    this.#patch({ serverOrigin, session: toPublicSession(session) });
    await this.refreshActiveBrowserTab();

    if (session !== null) {
      const snap = await loadSessionSnapshot({
        serverOrigin: session.serverOrigin,
        userId: session.account.id,
        deviceId: session.deviceId,
      });
      if (snap !== null) {
        const liveTabs = await chrome.tabs.query({});
        this.#localTabToLogical = pruneStaleTabBindings(
          snap.localTabToLogical,
          liveTabs,
          snap.tabs,
          snap.leaderLogicalTabIds,
          snap.localTabExpectedUrl,
        );
        this.#boundTabExpectedUrl.clear();
        for (const [tabId, logicalId] of this.#localTabToLogical) {
          const savedExpected = snap.localTabExpectedUrl?.[String(tabId)];
          const roomTab = snap.tabs.find((t) => t.id === logicalId);
          if (savedExpected !== undefined) {
            this.#boundTabExpectedUrl.set(tabId, savedExpected);
          } else if (roomTab !== undefined) {
            this.#boundTabExpectedUrl.set(tabId, roomTab.url);
          }
        }
        this.#restoredLeaderLogicalTabIds = new Set(snap.leaderLogicalTabIds ?? []);
        this.#mediaGroupsConnGen = null;
        this.#pendingOps = snap.pendingOps;
        this.#hasConfirmedSnapshot = snap.hasConfirmedSnapshot;
        this.#patch({
          activeRoomId: snap.activeRoomId,
          roomEpoch: snap.roomEpoch,
          serverSeq: snap.serverSeq,
          tabs: snap.tabs,
          order: snap.order,
          useLocalTabGroup: snap.useLocalTabGroup,
          localPausedByUser: snap.localPausedByUser,
          activeLogicalTabId:
            this.#state.activeTabId !== null
              ? (this.#localTabToLogical.get(this.#state.activeTabId) ?? null)
              : null,
        });
      }
      this.#socket.connect(session.serverOrigin, session.accessToken);
      void this.#refreshRoomsSafe().catch(() => undefined);
    }
  }

  public async refreshActiveBrowserTab(): Promise<void> {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    const activeTabId = tab?.id ?? null;
    const activeLogicalTabId =
      activeTabId !== null ? (this.#localTabToLogical.get(activeTabId) ?? null) : null;
    const prevLogical = this.#state.activeLogicalTabId;
    this.#patch({
      activeTabId,
      activeTabUrl: tab?.url ?? null,
      activeTabTitle: tab?.title ?? null,
      activeLogicalTabId,
    });
    if (
      prevLogical !== activeLogicalTabId &&
      this.#state.activeRoomId !== null &&
      this.#socket.connected
    ) {
      void this.#sendCurrentPresence();
    }
    this.#recomputeNotice();
  }

  #isAuthoritativeLeaderForTab(logicalId: string): boolean {
    const session = this.#session;
    return (
      session !== null &&
      this.#socket.connected &&
      this.#mediaGroupsConnGen === this.#socket.generation &&
      this.#state.mediaGroups.some(
        (g) => g.leaderDeviceId === session.deviceId && g.target?.logicalTabId === logicalId,
      )
    );
  }

  #isPendingLeaderForTab(logicalId: string): boolean {
    return (
      this.#session !== null &&
      this.#mediaGroupsConnGen !== this.#socket.generation &&
      this.#restoredLeaderLogicalTabIds.has(logicalId)
    );
  }

  /**
   * Re-injects page-runtime and re-initializes media sync whenever a bound room tab finishes loading
   * (solves newly created follower tabs missing init while loading/about:blank).
   */
  public async handleBrowserTabCompleted(tabId: number, url?: string): Promise<void> {
    const logicalId = this.#localTabToLogical.get(tabId);
    if (logicalId === undefined || this.#state.activeRoomId === null || !url) {
      return;
    }
    if (!/^https?:\/\//iu.test(url)) {
      // Non-shareable scheme (e.g. file:, chrome:, about:): unbind so OPEN_SHARED_TAB won't hijack it
      this.#localTabToLogical.delete(tabId);
      this.#lastMediaObserved.delete(tabId);
      this.#patch({
        localMediaSyncedTargetKey: null,
        ...(this.#state.activeLogicalTabId === logicalId ? { activeLogicalTabId: null } : {}),
      });
      void chrome.tabs
        .sendMessage(tabId, { type: "slim.page.dispose" } satisfies BgToPageMessage)
        .catch(() => undefined);
      void this.#persistLocalSession();
      return;
    }
    const shared = this.#state.tabs.find((t) => t.id === logicalId);
    if (shared === undefined) return;
    // Invalidate reloaded tab's media confirmation BEFORE permission checks so revoked permission never leaves stale badge!
    const isActiveGroupTarget = this.#state.mediaGroups.some(
      (g) => g.target?.logicalTabId === logicalId,
    );
    this.#lastMediaObserved.delete(tabId);
    this.#patch({
      localMediaSyncedTargetKey: null,
      ...(this.#state.autoplayBlocked && isActiveGroupTarget ? { autoplayBlocked: false } : {}),
    });
    this.#recomputeNotice();

    // Document isolation: if the user navigated this tab to an unrelated page, unbind & dispose!
    if (!sameBoundDocumentUrl(url, shared.url)) {
      let sameOrigin: boolean;
      try {
        sameOrigin = new URL(url).origin === new URL(shared.url).origin;
      } catch {
        sameOrigin = false;
      }
      const isAuthoritativeLeader = this.#isAuthoritativeLeaderForTab(logicalId);
      const isRestoredLeaderPending = this.#isPendingLeaderForTab(logicalId);
      const expectedFollowerUrl = this.#boundTabExpectedUrl.get(tabId);
      const stayedOnFollowerEpisode =
        sameOrigin &&
        expectedFollowerUrl !== undefined &&
        sameBoundDocumentUrl(url, expectedFollowerUrl);
      if (
        !sameOrigin ||
        (!isAuthoritativeLeader && !isRestoredLeaderPending && !stayedOnFollowerEpisode)
      ) {
        this.#localTabToLogical.delete(tabId);
        this.#boundTabExpectedUrl.delete(tabId);
        this.#patch({
          ...(this.#state.activeLogicalTabId === logicalId ? { activeLogicalTabId: null } : {}),
        });
        void chrome.tabs
          .sendMessage(tabId, { type: "slim.page.dispose" } satisfies BgToPageMessage)
          .catch(() => undefined);
        void this.#persistLocalSession();
        return;
      }
      // Same-origin offline/pending leader navigation or follower staying on prior episode:
      // preserve binding without stamping the room's mismatched revision onto this page.
      if (stayedOnFollowerEpisode) {
        // Freshly loaded follower document (e.g. arrived at B after room already moved to C):
        // inject page-runtime if permitted and deliver the follow-episode prompt so user isn't stranded.
        const hasPerm = await chrome.permissions
          .contains({ origins: [`${new URL(url).origin}/*`] })
          .catch(() => false);
        if (hasPerm && this.#localTabToLogical.get(tabId) === logicalId) {
          await chrome.scripting
            .executeScript({ target: { tabId }, files: ["content-scripts/page-runtime.js"] })
            .catch(() => undefined);
          const leaderGroup = this.#state.mediaGroups.find(
            (g) => g.target?.logicalTabId === logicalId,
          );
          const leaderName =
            leaderGroup?.members.find((m) => m.activeDeviceId === leaderGroup.leaderDeviceId)
              ?.displayName ?? "领播者";
          void chrome.tabs
            .sendMessage(tabId, {
              type: "slim.hud.episode-prompt",
              leaderName,
              logicalTabId: logicalId,
            } satisfies BgToPageMessage)
            .catch(() => undefined);
        }
      }
      return;
    }
    const hasPerm = await chrome.permissions
      .contains({ origins: [`${new URL(url).origin}/*`] })
      .catch(() => false);
    if (!hasPerm) return;
    await chrome.scripting
      .executeScript({ target: { tabId }, files: ["content-scripts/page-runtime.js"] })
      .catch(() => undefined);
    await this.#initBoundPage(tabId, shared);
    void this.#pushMediaSyncToFollower(this.#state.mediaGroups);
  }

  public handleBrowserTabRemoved(tabId: number): void {
    this.#echoGuard.clear(tabId);
    this.#lastMediaObserved.delete(tabId);
    const timer = this.#spaNavTimers.get(tabId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.#spaNavTimers.delete(tabId);
    }
    if (this.#localTabToLogical.delete(tabId)) {
      if (this.#state.activeTabId === tabId)
        this.#patch({ localMediaSyncedTargetKey: null, activeLogicalTabId: null });
      this.#boundTabExpectedUrl.delete(tabId);
      void this.#persistLocalSession();
      if (this.#state.activeRoomId !== null && this.#socket.connected) {
        void this.#sendCurrentPresence();
      }
    }
  }

  public handleBrowserTabUrlChange(tabId: number, url: string): void {
    const logicalId = this.#localTabToLogical.get(tabId);
    if (logicalId === undefined) return;
    if (!/^https?:\/\//iu.test(url)) {
      this.#localTabToLogical.delete(tabId);
      this.#lastMediaObserved.delete(tabId);
      this.#patch({
        localMediaSyncedTargetKey: null,
        ...(this.#state.activeLogicalTabId === logicalId ? { activeLogicalTabId: null } : {}),
      });
      void chrome.tabs
        .sendMessage(tabId, { type: "slim.page.dispose" } satisfies BgToPageMessage)
        .catch(() => undefined);
      void this.#persistLocalSession();
      return;
    }
    const shared = this.#state.tabs.find((t) => t.id === logicalId);
    if (this.#echoGuard.consumeIfEcho(tabId, url, logicalId)) {
      // Persist the confirmed arrival URL so a mid-navigation room advance (B -> C) does not
      // cause tab completion on B to unbind the follower against stale expectedUrl A.
      const prevExpected = this.#boundTabExpectedUrl.get(tabId);
      this.#boundTabExpectedUrl.set(tabId, url);
      if (prevExpected !== url) {
        void this.#persistLocalSession();
      }
      if (shared !== undefined) {
        if (sameBoundDocumentUrl(url, shared.url)) {
          // Same-document navigations (e.g. hash-routed `#/watch/1` -> `#/watch/2`) do not fire
          // tabs.onUpdated status="complete", so reinitialize the page immediately upon echo confirmation.
          void this.#initBoundPage(tabId, shared)
            .then(() => this.#pushMediaSyncToFollower(this.#state.mediaGroups))
            .catch(() => undefined);
        } else {
          // Room already moved further (e.g. to C) while follower was arriving at B: keep binding & prompt for C
          const leaderGroup = this.#state.mediaGroups.find(
            (g) => g.target?.logicalTabId === logicalId,
          );
          const leaderName =
            leaderGroup?.members.find((m) => m.activeDeviceId === leaderGroup.leaderDeviceId)
              ?.displayName ?? "领播者";
          void chrome.tabs
            .sendMessage(tabId, {
              type: "slim.hud.episode-prompt",
              leaderName,
              logicalTabId: logicalId,
            } satisfies BgToPageMessage)
            .catch(() => undefined);
        }
      }
      return;
    }

    const existingTimer = this.#spaNavTimers.get(tabId);
    if (existingTimer !== undefined) {
      clearTimeout(existingTimer);
      this.#spaNavTimers.delete(tabId);
    }

    if (shared === undefined) {
      return;
    }
    if (sameBoundDocumentUrl(shared.url, url)) {
      const expectedUrl = this.#boundTabExpectedUrl.get(tabId);
      if (expectedUrl === undefined || !sameBoundDocumentUrl(url, expectedUrl)) {
        // Follower manually caught up to the room's current episode (same-document SPA navigation):
        // reinitialize page-runtime with the new revision and resume playback sync immediately.
        void this.#initBoundPage(tabId, shared)
          .then(() => this.#pushMediaSyncToFollower(this.#state.mediaGroups))
          .catch(() => undefined);
      }
      return;
    }

    const session = this.#session;
    const roomId = this.#state.activeRoomId;
    const isAuthoritativeLeader = this.#isAuthoritativeLeaderForTab(logicalId);
    const isRestoredLeaderPending = this.#isPendingLeaderForTab(logicalId);
    const isLeadingThisTab = isAuthoritativeLeader || isRestoredLeaderPending;
    const expectedFollowerUrl = this.#boundTabExpectedUrl.get(tabId);
    if (
      !isLeadingThisTab &&
      expectedFollowerUrl !== undefined &&
      sameBoundDocumentUrl(url, expectedFollowerUrl)
    ) {
      // Follower clicked an in-page section anchor (e.g. `#reply`) while staying on its prior episode:
      // keep the binding & "follow episode" prompt intact.
      return;
    }
    let crossOrigin: boolean;
    try {
      crossOrigin = new URL(url).origin !== new URL(shared.url).origin;
    } catch {
      crossOrigin = true;
    }
    if (!isLeadingThisTab || crossOrigin) {
      // Follower navigation OR leader cross-origin navigation: unbind & dispose (never broadcast private cross-origin URLs!)
      this.#localTabToLogical.delete(tabId);
      this.#boundTabExpectedUrl.delete(tabId);
      this.#lastMediaObserved.delete(tabId);
      this.#patch({
        localMediaSyncedTargetKey: null,
        ...(this.#state.activeLogicalTabId === logicalId ? { activeLogicalTabId: null } : {}),
      });
      void chrome.tabs
        .sendMessage(tabId, { type: "slim.page.dispose" } satisfies BgToPageMessage)
        .catch(() => undefined);
      void this.#persistLocalSession();
      return;
    }
    // Wait for authoritative leadership on the CURRENT connection before publishing tab.navigate
    if (session === null || roomId === null || !isAuthoritativeLeader) {
      return;
    }

    this.#spaNavTimers.set(
      tabId,
      setTimeout(() => {
        this.#spaNavTimers.delete(tabId);
        if (
          !this.#isAuthoritativeLeaderForTab(logicalId) ||
          this.#localTabToLogical.get(tabId) !== logicalId ||
          this.#state.activeRoomId !== roomId
        ) {
          return;
        }
        void this.#submitUserOp({
          type: "tab.navigate",
          logicalTabId: logicalId,
          url: canonicalBoundDocumentUrl(url),
        }).catch(() => undefined);
      }, 200),
    );
  }

  public async handlePageMessage(
    senderTabId: number | undefined,
    message: PageToBgMessage,
  ): Promise<void> {
    await this.ensureReady();
    if (senderTabId === undefined || !this.#localTabToLogical.has(senderTabId)) return;

    switch (message.type) {
      case "slim.danmaku.send":
        await this.#sendDanmakuForTab(senderTabId, message.text, message.documentRevision);
        return;
      case "slim.page.spa-url":
        this.handleBrowserTabUrlChange(senderTabId, message.url);
        return;
      case "slim.page.follow-episode":
        await this.#openSharedTab(message.logicalTabId);
        return;
      case "slim.media.unbound":
        this.#lastMediaObserved.delete(senderTabId);
        if (
          this.#state.activeTabId === senderTabId ||
          this.#localTabToLogical.get(senderTabId) === this.#findMyGroupSharedTab()?.id
        )
          this.#patch({ localMediaSyncedTargetKey: null });
        return;
      case "slim.media.autoplay-blocked":
        this.#patch({ autoplayBlocked: true, localMediaSyncedTargetKey: null });
        this.#recomputeNotice();
        return;
      case "slim.media.autoplay-unlocked":
        this.#patch({ autoplayBlocked: false });
        this.#recomputeNotice();
        void this.#pushMediaSyncToFollower(this.#state.mediaGroups);
        return;
      case "slim.pointer.ping":
        await this.#sendPointerPing(
          senderTabId,
          message.x,
          message.y,
          message.isMediaRect,
          message.documentRevision,
          message.media,
          message.viewportWidth,
          message.viewportHeight,
        );
        return;
      case "slim.pen.stroke":
        this.#sendStrokePreview(senderTabId, message);
        return;
      case "slim.pen.clear":
        this.#sendStrokePreviewClear(senderTabId, message.previewId);
        return;
      case "slim.media.state": {
        const mappedLogical = this.#localTabToLogical.get(senderTabId);
        if (
          mappedLogical !== message.target.logicalTabId ||
          message.target.documentRevision.roomEpoch !== this.#state.roomEpoch ||
          message.target.documentRevision.tabUpdatedAtSeq !==
            this.#state.tabs.find((tab) => tab.id === mappedLogical)?.updatedAtSeq
        )
          return;
        this.#lastMediaObserved.set(senderTabId, {
          target: message.target,
          observed: message.observed,
        });
        const session = this.#session;
        const myFollowerGroup =
          session !== null
            ? this.#state.mediaGroups.find(
                (g) =>
                  g.target?.logicalTabId === message.target.logicalTabId &&
                  g.leaderDeviceId !== session.deviceId &&
                  g.members.some((m) => m.activeDeviceId === session.deviceId),
              )
            : undefined;
        const ageMs = myFollowerGroup ? this.#observationAge(myFollowerGroup) : Infinity;
        const targetKey =
          myFollowerGroup &&
          this.#mediaGroupsConnGen === this.#socket.generation &&
          this.#socket.connected &&
          !this.#state.localPausedByUser &&
          !this.#state.autoplayBlocked &&
          followsObservation(myFollowerGroup, message.target, message.observed, ageMs)
            ? `${message.target.logicalTabId}|${message.target.documentRevision.roomEpoch}|${message.target.mediaKey}|${message.target.documentRevision.tabUpdatedAtSeq}`
            : null;
        if (targetKey !== null) {
          if (this.#confirmationExpiry !== null) clearTimeout(this.#confirmationExpiry);
          // Page heartbeats are 2s apart. Never hold a stale checkmark through suspension.
          this.#confirmationExpiry = setTimeout(() => {
            this.#confirmationExpiry = null;
            if (this.#state.localMediaSyncedTargetKey === targetKey)
              this.#patch({ localMediaSyncedTargetKey: null });
          }, MEDIA_SAMPLE_TTL_MS - ageMs);
        }
        if (myFollowerGroup && this.#state.localMediaSyncedTargetKey !== targetKey) {
          this.#patch({ localMediaSyncedTargetKey: targetKey });
        }
        const isFollower = myFollowerGroup !== undefined;
        if (isFollower && message.trigger === "source-confirmed") {
          await this.#pushMediaSyncToFollower(this.#state.mediaGroups);
          return;
        }
        if (isFollower && message.userInitiated) {
          // Natural playback end (`ended === true`) is NOT a manual local pause!
          if (message.trigger === "pause" && message.observed.paused && !message.observed.ended) {
            this.#patch({ localPausedByUser: true, localMediaSyncedTargetKey: null });
            void this.#persistLocalSession();
            this.#recomputeNotice();
          } else if (message.trigger === "play" && this.#state.localPausedByUser) {
            this.#patch({ localPausedByUser: false });
            void this.#persistLocalSession();
            this.#recomputeNotice();
          }
          return;
        }
        await this.#maybeSendLeaderHeartbeat(senderTabId, message.target, message.observed);
      }
    }
  }

  public async dispatch(command: SlimCommand): Promise<SlimState> {
    await this.ensureReady();
    try {
      if (command.type !== "CLEAR_NOTICE" && this.#state.notice?.kind === "ERROR") {
        this.#patch({ notice: null });
      }
      switch (command.type) {
        case "GET_STATE":
          await this.refreshActiveBrowserTab();
          this.#recomputeNotice();
          return this.#state;
        case "CLEAR_NOTICE":
          this.#patch({ notice: null });
          return this.#state;
        case "SET_SERVER": {
          const origin = assertSafeServerOrigin(command.serverOrigin);
          if (origin !== this.#state.serverOrigin) {
            // Switch authoritative api client & displayed origin synchronously BEFORE any await
            // so a concurrent LOGIN cannot capture the previous server's client.
            this.#api = new SlimApiClient(origin);
            this.#patch({ serverOrigin: origin });
            await this.#logout();
            await chrome.storage.local.set({ [STORAGE_KEY_SERVER]: origin });
          }
          return this.#state;
        }
        case "LOGIN_PASSWORD":
          await this.#login(command.expectedServerOrigin, async (api, deviceId) =>
            api.loginWithPassword({
              username: command.username.trim(),
              password: command.password,
              deviceId,
            }),
          );
          return this.#state;
        case "LOGIN_KEY":
          await this.#login(command.expectedServerOrigin, async (api, deviceId) =>
            api.loginWithKey({
              activationKey: command.activationKey.trim(),
              deviceId,
            }),
          );
          return this.#state;
        case "LOGOUT":
          await this.#logout();
          return this.#state;
        case "REFRESH_ROOMS":
          await this.#refreshRoomsSafe();
          return this.#state;
        case "CREATE_ROOM":
          await this.#withBusy(async () => {
            const session = this.#requireSession();
            const snapGen = this.#sessionGeneration;
            const myRoomGen = ++this.#roomTransitionGen;
            const api = this.#api;
            const room = await api.createRoom(session.accessToken, command.name.trim());
            if (
              this.#session !== session ||
              this.#sessionGeneration !== snapGen ||
              this.#roomTransitionGen !== myRoomGen
            ) {
              return;
            }
            await this.#refreshRoomsSafe();
            if (
              this.#session !== session ||
              this.#sessionGeneration !== snapGen ||
              this.#roomTransitionGen !== myRoomGen
            ) {
              return;
            }
            await this.#enterRoom(room.id, myRoomGen);
          });
          return this.#state;
        case "JOIN_ROOM":
          await this.#withBusy(async () => {
            const session = this.#requireSession();
            const snapGen = this.#sessionGeneration;
            const myRoomGen = ++this.#roomTransitionGen;
            const api = this.#api;
            await api.joinPublicRoom(session.accessToken, command.roomId.trim());
            if (
              this.#session !== session ||
              this.#sessionGeneration !== snapGen ||
              this.#roomTransitionGen !== myRoomGen
            ) {
              return;
            }
            await this.#refreshRoomsSafe();
            if (
              this.#session !== session ||
              this.#sessionGeneration !== snapGen ||
              this.#roomTransitionGen !== myRoomGen
            ) {
              return;
            }
            await this.#enterRoom(command.roomId.trim(), myRoomGen);
          });
          return this.#state;
        case "ENTER_ROOM":
          await this.#withBusy(() => this.#enterRoom(command.roomId));
          return this.#state;
        case "LEAVE_ROOM_VIEW":
          this.#roomTransitionGen += 1;
          await this.#resetRoomRuntime(true);
          return this.#state;
        case "SHARE_ACTIVE_TAB":
          await this.#withBusy(() =>
            this.#shareTab(command.tabId, command.url, command.expectedRoomId),
          );
          return this.#state;
        case "OPEN_SHARED_TAB":
          await this.#openSharedTab(command.logicalTabId);
          return this.#state;
        case "CLOSE_SHARED_TAB":
          await this.#withBusy(() =>
            this.#submitUserOp({ type: "tab.close", logicalTabId: command.logicalTabId }),
          );
          return this.#state;
        case "START_WATCHING_ACTIVE_TAB":
          await this.#withBusy(() =>
            this.#startWatchingTab(command.tabId, command.url, command.expectedRoomId),
          );
          return this.#state;
        case "JOIN_PLAYBACK_GROUP":
          await this.#withBusy(() =>
            this.#joinPlaybackGroup(command.groupId, command.expectedLogicalTabId),
          );
          return this.#state;
        case "LEAVE_PLAYBACK_GROUP":
          await this.#withBusy(async () => {
            await this.#sendGroupAction("group.leave", command.groupId);
            this.#patch({
              localPausedByUser: false,
              autoplayBlocked: false,
              localMediaSyncedTargetKey: null,
            });
          });
          return this.#state;
        case "CLOSE_PLAYBACK_GROUP":
          await this.#withBusy(() => this.#sendGroupAction("group.close", command.groupId));
          return this.#state;
        case "TRANSFER_LEADER":
          await this.#withBusy(() =>
            this.#transferLeader(command.groupId, command.targetUserId, command.targetDeviceId),
          );
          return this.#state;
        case "TAKEOVER_LEADER":
          await this.#withBusy(() => this.#sendGroupAction("group.takeover", command.groupId));
          return this.#state;
        case "RESUME_FOLLOW_SYNC":
          this.#patch({ localPausedByUser: false, autoplayBlocked: false });
          void this.#persistLocalSession();
          this.#recomputeNotice();
          void this.#pushMediaSyncToFollower(this.#state.mediaGroups);
          return this.#state;
        case "SEND_DANMAKU":
          await this.#sendDanmakuFromSidepanel(command.text);
          return this.#state;
        case "SEND_REACTION":
          await this.#sendDanmakuFromSidepanel(command.emoji);
          return this.#state;
        case "TOGGLE_PEN":
          await this.#togglePenOnTab(command.tabId, command.url, command.expectedRoomId);
          return this.#state;
        case "TOGGLE_LOCAL_TAB_GROUP":
          this.#patch({ useLocalTabGroup: !this.#state.useLocalTabGroup });
          void this.#persistLocalSession();
          return this.#state;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.#patch({ notice: { kind: "ERROR", text: msg } });
      return this.#state;
    }
  }

  async #getOrCreateDeviceId(): Promise<string> {
    const stored = await chrome.storage.local.get(STORAGE_KEY_DEVICE);
    if (typeof stored[STORAGE_KEY_DEVICE] === "string" && stored[STORAGE_KEY_DEVICE].length > 0) {
      return stored[STORAGE_KEY_DEVICE];
    }
    const id = crypto.randomUUID();
    await chrome.storage.local.set({ [STORAGE_KEY_DEVICE]: id });
    return id;
  }

  async #login(
    expectedServerOrigin: string | undefined,
    fn: (
      api: SlimApiClient,
      deviceId: string,
    ) => Promise<{
      accessToken: string;
      refreshToken: string;
      account: SlimSession["account"];
    }>,
  ): Promise<void> {
    await this.#withBusy(async () => {
      const issuingApi = this.#api;
      const issuingOrigin = issuingApi.origin;
      if (expectedServerOrigin !== undefined && expectedServerOrigin !== issuingOrigin) {
        throw new Error("服务器地址已切换，请确认后再登录");
      }
      const expectedGen = ++this.#sessionGeneration;
      const deviceId = await this.#getOrCreateDeviceId();
      // Re-check origin/generation BEFORE transmitting credentials over the network
      if (this.#sessionGeneration !== expectedGen || this.#api.origin !== issuingOrigin) {
        return;
      }
      const auth = await fn(issuingApi, deviceId);
      // Discard stale login if SET_SERVER, LOGOUT, or another login ran while awaiting
      if (this.#sessionGeneration !== expectedGen || this.#state.serverOrigin !== issuingOrigin) {
        return;
      }
      // Detach any previous account's room runtime & pending ops before publishing the new account
      this.#pendingOps = [];
      await this.#resetRoomRuntime(false);
      await clearSessionSnapshot();
      if (this.#sessionGeneration !== expectedGen || this.#state.serverOrigin !== issuingOrigin) {
        return;
      }
      const session: SlimSession = {
        serverOrigin: issuingOrigin,
        deviceId,
        accessToken: auth.accessToken,
        refreshToken: auth.refreshToken,
        account: auth.account,
      };
      this.#session = session;
      await chrome.storage.local.set({ [STORAGE_KEY_SESSION]: session });
      if (this.#sessionGeneration !== expectedGen || this.#state.serverOrigin !== issuingOrigin) {
        return;
      }
      this.#patch({ session: toPublicSession(session), rooms: [] });
      this.#socket.connect(session.serverOrigin, session.accessToken);
      await this.#refreshRoomsSafe();
    });
  }

  async #logout(clearAllPending = true): Promise<void> {
    const session = this.#session;
    this.#sessionGeneration += 1;
    this.#session = null;
    if (clearAllPending) {
      this.#pendingOps = [];
    }
    this.#socket.disconnect();
    await this.#resetRoomRuntime(false);
    // Clear durable local credentials BEFORE remote revocation so SW termination can never resurrect them.
    await chrome.storage.local.remove(STORAGE_KEY_SESSION);
    await clearSessionSnapshot();
    this.#patch({
      session: null,
      rooms: [],
      connected: false,
      reconnecting: false,
      notice: null,
    });
    if (session !== null) {
      const originClient = new SlimApiClient(session.serverOrigin);
      void originClient.logout(session.refreshToken).catch(() => undefined);
    }
  }

  async #refreshSessionSingleFlight(): Promise<SlimSession | null> {
    if (this.#refreshTask !== null) return this.#refreshTask;
    const snapSession = this.#session;
    const snapGen = this.#sessionGeneration;
    if (snapSession === null) return null;

    this.#refreshTask = (async () => {
      try {
        const client = new SlimApiClient(snapSession.serverOrigin);
        const refreshed = await client.refreshSession(snapSession.refreshToken);
        if (this.#sessionGeneration !== snapGen || this.#session !== snapSession) return null;
        const next: SlimSession = {
          ...snapSession,
          accessToken: refreshed.accessToken,
          refreshToken: refreshed.refreshToken,
          account: refreshed.account,
        };
        this.#session = next;
        await chrome.storage.local.set({ [STORAGE_KEY_SESSION]: next });
        if (this.#sessionGeneration !== snapGen || this.#session !== next) return null;
        this.#patch({ session: toPublicSession(next) });
        return next;
      } catch (err) {
        if (
          err instanceof SlimApiError &&
          err.status === 401 &&
          this.#sessionGeneration === snapGen &&
          this.#session === snapSession
        ) {
          // Terminal auth failure: stop socket reconnect loop and clear invalid session immediately
          await this.#logout(true);
          this.#patch({ notice: { kind: "ERROR", text: "登录已过期，请重新登录" } });
        }
        return null;
      } finally {
        this.#refreshTask = null;
      }
    })();
    return this.#refreshTask;
  }

  async #refreshRoomsSafe(): Promise<void> {
    const session = this.#session;
    if (session === null) return;
    const snapGen = this.#sessionGeneration;
    const api = this.#api;
    try {
      const rooms = await api.listRooms(session.accessToken);
      if (this.#sessionGeneration !== snapGen || this.#session !== session) return;
      this.#patch({ rooms });
    } catch (err) {
      if (this.#sessionGeneration !== snapGen || this.#session !== session) return;
      if (err instanceof SlimApiError && err.status === 401) {
        const next = await this.#refreshSessionSingleFlight();
        if (next === null || this.#sessionGeneration !== snapGen || this.#session !== next) {
          throw err;
        }
        this.#socket.connect(next.serverOrigin, next.accessToken);
        const rooms = await api.listRooms(next.accessToken);
        if (this.#sessionGeneration !== snapGen || this.#session !== next) return;
        this.#patch({ rooms });
      } else {
        throw err;
      }
    }
  }

  async #resetRoomRuntime(reconnectClean: boolean): Promise<void> {
    this.#stopPresenceTimer();
    for (const timer of this.#spaNavTimers.values()) clearTimeout(timer);
    this.#spaNavTimers.clear();
    const prevTabs = [...this.#localTabToLogical.keys()];
    this.#localTabToLogical.clear();
    this.#boundTabExpectedUrl.clear();
    this.#restoredLeaderLogicalTabIds.clear();
    this.#mediaGroupsConnGen = null;
    this.#clockAnchorServerMs = null;
    this.#clockAnchorPerfMs = null;
    this.#remoteLeases.clear();
    this.#myPointerLease = null;
    this.#lastMediaObserved.clear();
    this.#hasConfirmedSnapshot = false;
    this.#presenceSeq = 0;
    this.#syncBuffer = null;
    this.#patch({ localMediaSyncedTargetKey: null });

    for (const tabId of prevTabs) {
      void chrome.tabs
        .sendMessage(tabId, { type: "slim.page.dispose" } satisfies BgToPageMessage)
        .catch(() => undefined);
    }

    this.#patch({
      activeRoomId: null,
      roomEpoch: 0,
      serverSeq: 0,
      tabs: [],
      order: [],
      mediaGroups: [],
      activeLogicalTabId: null,
      peers: [],
      recentDanmaku: [],
      localPausedByUser: false,
      autoplayBlocked: false,
      notice: null,
    });
    await this.#persistLocalSession();

    if (reconnectClean && this.#session !== null) {
      this.#socket.connect(this.#session.serverOrigin, this.#session.accessToken);
    }
  }

  async #enterRoom(roomId: string, expectedRoomGen?: number): Promise<void> {
    const snapSession = this.#session;
    const snapGen = this.#sessionGeneration;
    if (snapSession === null) return;
    const myRoomGen = expectedRoomGen ?? ++this.#roomTransitionGen;
    if (this.#roomTransitionGen !== myRoomGen) return;
    await this.#resetRoomRuntime(false);
    if (
      this.#session !== snapSession ||
      this.#sessionGeneration !== snapGen ||
      this.#roomTransitionGen !== myRoomGen
    ) {
      return;
    }
    this.#patch({ activeRoomId: roomId });
    await this.#persistLocalSession();
    if (
      this.#session !== snapSession ||
      this.#sessionGeneration !== snapGen ||
      this.#roomTransitionGen !== myRoomGen
    ) {
      return;
    }
    await this.#syncActiveRoom(roomId, true);
  }

  /**
   * Single-flight room sync scoped to (sessionGen, connGen, roomId) with queued follow-up slot.
   * Switches from buffered to live op delivery BEFORE any trailing persistence/presence await.
   */
  async #syncActiveRoom(roomId: string, isFirstJoinOrWake: boolean): Promise<void> {
    if (!this.#socket.connected || roomId !== this.#state.activeRoomId) return;
    if (this.#syncTask !== null) {
      this.#queuedSync = {
        roomId,
        isFirstJoinOrWake:
          isFirstJoinOrWake ||
          (this.#queuedSync?.roomId === roomId && this.#queuedSync.isFirstJoinOrWake),
      };
      await this.#syncTask;
      return;
    }

    let currentRoomId = roomId;
    let currentFirst = isFirstJoinOrWake;
    let lastSucceededRoomId: string | null = null;
    let lastSucceededSessionGen = -1;
    let lastSucceededConnGen = -1;

    let task: Promise<void> = Promise.resolve();
    task = (async () => {
      try {
        while (true) {
          const expectedSessionGen = this.#sessionGeneration;
          const expectedConnGen = this.#socket.generation;
          const targetRoom = currentRoomId;
          const isStillValid = () =>
            this.#sessionGeneration === expectedSessionGen &&
            this.#socket.generation === expectedConnGen &&
            this.#state.activeRoomId === targetRoom;

          let needGapResync = false;
          let syncSucceeded = false;
          let terminalAccessDenied = false;
          this.#syncBuffer = [];
          try {
            const applySyncResponse = (
              res: Awaited<ReturnType<SlimSocketClient["syncRoom"]>>,
            ): boolean => {
              if (!isStillValid()) return false;
              if (res.type === "room.snapshot") {
                if (res.state.roomId !== targetRoom) return false;
                const prevTabs = this.#state.tabs;
                const nextTabs = res.state.tabs.filter((t) => t.closedAtSeq === null);
                this.#hasConfirmedSnapshot = true;
                this.#patch({
                  roomEpoch: res.state.roomEpoch,
                  serverSeq: res.state.serverSeq,
                  tabs: nextTabs,
                  order: res.state.order,
                });
                // Reconcile bound pages against the new authoritative snapshot
                for (const [localTabId, logicalId] of [...this.#localTabToLogical.entries()]) {
                  const nextTab = nextTabs.find((t) => t.id === logicalId);
                  if (nextTab === undefined) {
                    this.#localTabToLogical.delete(localTabId);
                    this.#lastMediaObserved.delete(localTabId);
                    void chrome.tabs
                      .sendMessage(localTabId, {
                        type: "slim.page.dispose",
                      } satisfies BgToPageMessage)
                      .catch(() => undefined);
                  } else {
                    const prevTab = prevTabs.find((t) => t.id === logicalId);
                    if (prevTab === undefined || prevTab.updatedAtSeq !== nextTab.updatedAtSeq) {
                      void chrome.tabs
                        .get(localTabId)
                        .then((live) => {
                          const latestTab = this.#state.tabs.find((t) => t.id === logicalId);
                          if (
                            !isStillValid() ||
                            this.#localTabToLogical.get(localTabId) !== logicalId ||
                            latestTab === undefined ||
                            latestTab.updatedAtSeq !== nextTab.updatedAtSeq
                          ) {
                            return;
                          }
                          if (!live.url || !sameBoundDocumentUrl(live.url, nextTab.url)) {
                            const effectiveLiveUrl = live.pendingUrl ?? live.url;
                            let sameOrigin = false;
                            if (effectiveLiveUrl && /^https?:\/\//iu.test(effectiveLiveUrl)) {
                              try {
                                sameOrigin =
                                  new URL(effectiveLiveUrl).origin === new URL(nextTab.url).origin;
                              } catch {
                                sameOrigin = false;
                              }
                            }
                            const expectedFollowerUrl = this.#boundTabExpectedUrl.get(localTabId);
                            const matchesUrlOrPending = (targetUrl: string): boolean =>
                              (live.url !== undefined &&
                                sameBoundDocumentUrl(live.url, targetUrl)) ||
                              (live.pendingUrl !== undefined &&
                                sameBoundDocumentUrl(live.pendingUrl, targetUrl));
                            const stayedOnPrevShared =
                              (prevTab !== undefined && matchesUrlOrPending(prevTab.url)) ||
                              (expectedFollowerUrl !== undefined &&
                                matchesUrlOrPending(expectedFollowerUrl));
                            const isLeaderTab =
                              this.#isAuthoritativeLeaderForTab(logicalId) ||
                              this.#isPendingLeaderForTab(logicalId);
                            if (sameOrigin && stayedOnPrevShared && !isLeaderTab) {
                              // Server advanced shared tab while follower stayed on prior episode:
                              // keep binding & prompt follower to jump to the new episode.
                              const group = this.#state.mediaGroups.find(
                                (g) => g.target?.logicalTabId === logicalId,
                              );
                              const leaderName =
                                group?.members.find(
                                  (m) => m.activeDeviceId === group.leaderDeviceId,
                                )?.displayName ?? "领播";
                              void chrome.tabs
                                .sendMessage(localTabId, {
                                  type: "slim.hud.episode-prompt",
                                  leaderName,
                                  logicalTabId: logicalId,
                                } satisfies BgToPageMessage)
                                .catch(() => undefined);
                            } else if (sameOrigin && isLeaderTab) {
                              // Leader navigated same-origin while offline: keep binding for reconciliation
                            } else {
                              this.#localTabToLogical.delete(localTabId);
                              this.#lastMediaObserved.delete(localTabId);
                              void chrome.tabs
                                .sendMessage(localTabId, {
                                  type: "slim.page.dispose",
                                } satisfies BgToPageMessage)
                                .catch(() => undefined);
                            }
                          } else {
                            void this.#initBoundPage(localTabId, nextTab);
                          }
                        })
                        .catch(() => {
                          this.#localTabToLogical.delete(localTabId);
                        });
                    }
                  }
                }
                return true;
              }
              if (
                res.type === "room.delta" &&
                res.roomId === targetRoom &&
                res.roomEpoch === this.#state.roomEpoch &&
                res.fromServerSeq === this.#state.serverSeq
              ) {
                for (const op of res.operations) {
                  if (this.#applyCommittedOp(op)) needGapResync = true;
                }
                return true;
              }
              return false;
            };

            const first = await this.#socket.syncRoom({
              protocolVersion: 1,
              roomId: targetRoom,
              roomEpoch: this.#hasConfirmedSnapshot ? this.#state.roomEpoch : 0,
              lastServerSeq: this.#hasConfirmedSnapshot ? this.#state.serverSeq : 0,
              hasConfirmedSnapshot: this.#hasConfirmedSnapshot,
            });
            if (isStillValid()) {
              let applied = applySyncResponse(first);
              if (!applied && isStillValid()) {
                const full = await this.#socket.syncRoom({
                  protocolVersion: 1,
                  roomId: targetRoom,
                  roomEpoch: 0,
                  lastServerSeq: 0,
                  hasConfirmedSnapshot: false,
                });
                if (isStillValid()) applied = applySyncResponse(full);
              }
              syncSucceeded = applied;

              if (syncSucceeded && currentFirst && this.#hasConfirmedSnapshot && isStillValid()) {
                const catchup = await this.#socket.syncRoom({
                  protocolVersion: 1,
                  roomId: targetRoom,
                  roomEpoch: this.#state.roomEpoch,
                  lastServerSeq: this.#state.serverSeq,
                  hasConfirmedSnapshot: true,
                });
                if (isStillValid() && !applySyncResponse(catchup)) {
                  needGapResync = true;
                }
              }

              if (syncSucceeded) {
                while (this.#syncBuffer !== null && this.#syncBuffer.length > 0 && isStillValid()) {
                  const batch = this.#syncBuffer
                    .splice(0)
                    .sort((a, b) => a.serverSeq - b.serverSeq);
                  for (const op of batch) {
                    if (this.#applyCommittedOp(op)) needGapResync = true;
                  }
                }
              }
            }
          } catch (err) {
            syncSucceeded = false;
            if (
              err instanceof AckRejectedError &&
              (err.code === "FORBIDDEN" || err.code === "ROOM_NOT_FOUND")
            ) {
              terminalAccessDenied = true;
            }
          }

          // Switch back to live op delivery BEFORE any trailing await so concurrent commits are never lost!
          this.#syncBuffer = null;

          if (terminalAccessDenied && isStillValid()) {
            // Purge pending ops for the revoked/deleted room so they never exhaust the global quota
            this.#pendingOps = this.#pendingOps.filter((p) => p.roomId !== targetRoom);
            await this.#resetRoomRuntime(true);
            this.#patch({ notice: { kind: "ERROR", text: "无权访问该房间或房间已解散" } });
            break;
          }

          if (needGapResync && isStillValid() && this.#socket.connected) {
            currentFirst = false;
            continue;
          }

          if (syncSucceeded && isStillValid()) {
            await this.#persistLocalSession();
            if (isStillValid()) {
              await this.#sendCurrentPresence();
            }
            if (isStillValid()) {
              this.#startPresenceTimer();
              lastSucceededRoomId = targetRoom;
              lastSucceededSessionGen = expectedSessionGen;
              lastSucceededConnGen = expectedConnGen;
              void this.#reconcileBoundTabsAfterSync();
            }
          } else if (!syncSucceeded && isStillValid() && this.#socket.connected) {
            setTimeout(() => {
              if (this.#state.activeRoomId === targetRoom && this.#socket.connected) {
                void this.#syncActiveRoom(targetRoom, false);
              }
            }, 3_000);
          }

          const queued = this.#queuedSync;
          this.#queuedSync = null;
          if (
            queued !== null &&
            this.#socket.connected &&
            queued.roomId === this.#state.activeRoomId
          ) {
            currentRoomId = queued.roomId;
            currentFirst = queued.isFirstJoinOrWake;
            continue;
          }
          break;
        }
      } finally {
        this.#syncBuffer = null;
        if (this.#syncTask === task) {
          this.#syncTask = null;
        }
      }
    })();

    this.#syncTask = task;
    await task;
    if (
      lastSucceededRoomId !== null &&
      this.#state.activeRoomId === lastSucceededRoomId &&
      this.#sessionGeneration === lastSucceededSessionGen &&
      this.#socket.generation === lastSucceededConnGen &&
      this.#socket.connected
    ) {
      await this.#replayPendingOps(
        lastSucceededRoomId,
        lastSucceededSessionGen,
        lastSucceededConnGen,
      );
    }
  }

  #startPresenceTimer(): void {
    this.#stopPresenceTimer();
    this.#presenceTimer = setInterval(() => {
      if (this.#state.activeRoomId !== null && this.#socket.connected) {
        void this.#sendCurrentPresence();
      }
    }, PRESENCE_RENEW_MS);
  }

  #stopPresenceTimer(): void {
    if (this.#presenceTimer !== null) {
      clearInterval(this.#presenceTimer);
      this.#presenceTimer = null;
    }
  }

  /**
   * Sends strict `presence.update.v2` required within 12s by `presence-service.ts:267-310`
   * for ALL media, danmaku, pointer, and drawing commands on the live Guangzhou VPS.
   */
  async #sendCurrentPresence(overrideLogicalTabId?: string): Promise<void> {
    const roomId = this.#state.activeRoomId;
    if (roomId === null || !this.#socket.connected) return;
    const logicalId = overrideLogicalTabId ?? this.#state.activeLogicalTabId;
    const shared = logicalId ? this.#state.tabs.find((t) => t.id === logicalId) : undefined;
    const boundTabId = shared ? this.#findLocalTabForLogical(shared.id) : null;
    const mediaTarget =
      boundTabId !== null ? this.#lastMediaObserved.get(boundTabId)?.target : undefined;

    const expectedSessionGen = this.#sessionGeneration;
    const expectedConnGen = this.#socket.generation;
    const sentPerf = performance.now();
    try {
      const ack = await this.#socket.sendPresenceUpdate({
        type: "presence.update.v2",
        protocolVersion: 1,
        roomId,
        logicalTabId: shared ? shared.id : null,
        contentContext: shared
          ? {
              documentRevision: {
                roomEpoch: this.#state.roomEpoch,
                tabUpdatedAtSeq: shared.updatedAtSeq,
              },
              canonicalPageIdentity: canonicalSharedPageIdentity(shared.url),
              contentSignature: null,
              media:
                mediaTarget !== undefined
                  ? { provider: mediaTarget.provider, mediaKey: mediaTarget.mediaKey }
                  : null,
            }
          : null,
      });
      // Anchor validated presence.ack.expiresAt only when room & session/connection match
      if (
        ack.roomId === roomId &&
        this.#sessionGeneration === expectedSessionGen &&
        this.#socket.generation === expectedConnGen &&
        typeof ack.expiresAt === "number"
      ) {
        const midPerf = (sentPerf + performance.now()) / 2;
        this.#clockAnchorServerMs = ack.expiresAt - 30_000;
        this.#clockAnchorPerfMs = midPerf;
      }
    } catch {
      // Presence renewal will retry on next 8.5s tick
    }
  }

  async #submitUserOp(operation: DurableOperationInput, expectedRoomId?: string): Promise<void> {
    const session = this.#requireSession();
    const roomId = this.#requireRoomId();
    if (expectedRoomId !== undefined && roomId !== expectedRoomId) {
      throw new Error("房间已切换，已取消本次操作");
    }
    // Validate against strict protocol schema BEFORE journaling so invalid entries never poison replay.
    DurableOperationSchema.parse(operation);
    if (this.#pendingOps.length >= 20) {
      throw new Error("有过多未确认操作，请稍候重试");
    }
    const snapConnGen = this.#socket.generation;
    const pending: PendingUserOp = {
      clientOpId: crypto.randomUUID(),
      roomId,
      roomEpoch: this.#state.roomEpoch,
      baseServerSeq: this.#state.serverSeq,
      operation,
      createdAtMs: Date.now(),
    };
    this.#pendingOps = [...this.#pendingOps, pending];
    // Persist BEFORE emitting so SW crash mid-flight preserves original clientOpId.
    await this.#persistLocalSession();
    // Recheck leadership and connection generation immediately before transmitting tab.navigate
    if (
      pending.operation.type === "tab.navigate" &&
      (!this.#isAuthoritativeLeaderForTab(pending.operation.logicalTabId) ||
        this.#socket.generation !== snapConnGen ||
        this.#state.activeRoomId !== roomId)
    ) {
      this.#pendingOps = this.#pendingOps.filter((p) => p.clientOpId !== pending.clientOpId);
      await this.#persistLocalSession();
      return;
    }
    try {
      await this.#socket.submitOperation({
        protocolVersion: 1,
        clientOpId: pending.clientOpId,
        roomId: pending.roomId,
        roomEpoch: pending.roomEpoch,
        deviceId: session.deviceId,
        baseServerSeq: pending.baseServerSeq,
        operation: pending.operation,
      });
      this.#pendingOps = this.#pendingOps.filter((p) => p.clientOpId !== pending.clientOpId);
      await this.#persistLocalSession();
    } catch (err) {
      const correlated =
        err instanceof AckRejectedError &&
        (err.ack.clientOpId === undefined || err.ack.clientOpId === pending.clientOpId);
      if (correlated && TERMINAL_OP_ERRORS.has(err.code)) {
        this.#pendingOps = this.#pendingOps.filter((p) => p.clientOpId !== pending.clientOpId);
        await this.#persistLocalSession();
      }
      throw err;
    }
  }

  async #replayPendingOps(
    expectedRoomId: string,
    expectedSessionGen: number,
    expectedConnGen: number,
  ): Promise<void> {
    const session = this.#session;
    if (session === null || !this.#socket.connected || this.#pendingOps.length === 0) return;
    const isStillScoped = () =>
      this.#state.activeRoomId === expectedRoomId &&
      this.#sessionGeneration === expectedSessionGen &&
      this.#socket.generation === expectedConnGen &&
      this.#socket.connected;

    let replayedAny = false;
    for (const op of [...this.#pendingOps]) {
      if (!isStillScoped()) break;
      if (op.roomId !== expectedRoomId) continue;
      // Validate local op payload separately from inbound ACK parsing so malformed ACKs never erase valid ops
      if (!DurableOperationSchema.safeParse(op.operation).success) {
        this.#pendingOps = this.#pendingOps.filter((p) => p.clientOpId !== op.clientOpId);
        continue;
      }
      // Drop stale tab.navigate if this device is no longer the confirmed leader on the current connection
      if (op.operation.type === "tab.navigate") {
        if (!this.#isAuthoritativeLeaderForTab(op.operation.logicalTabId)) {
          this.#pendingOps = this.#pendingOps.filter((p) => p.clientOpId !== op.clientOpId);
          continue;
        }
      }
      try {
        await this.#socket.submitOperation({
          protocolVersion: 1,
          clientOpId: op.clientOpId,
          roomId: op.roomId,
          roomEpoch: op.roomEpoch,
          deviceId: session.deviceId,
          baseServerSeq: op.baseServerSeq,
          operation: op.operation,
        });
        this.#pendingOps = this.#pendingOps.filter((p) => p.clientOpId !== op.clientOpId);
        replayedAny = true;
      } catch (err) {
        const correlated =
          err instanceof AckRejectedError &&
          (err.ack.clientOpId === undefined || err.ack.clientOpId === op.clientOpId);
        if (
          correlated &&
          (TERMINAL_OP_ERRORS.has(err.code) || err.code === "ROOM_EPOCH_MISMATCH")
        ) {
          this.#pendingOps = this.#pendingOps.filter((p) => p.clientOpId !== op.clientOpId);
        } else {
          break; // Still offline/timeout/uncorrelated ACK: keep original clientOpId for next reconnect
        }
      }
    }
    await this.#persistLocalSession();
    if (replayedAny && isStillScoped()) {
      await this.#syncActiveRoom(expectedRoomId, false);
    }
  }

  /** Enforces 1:1 authoritative local tab binding per logicalTabId (prevents duplicate leader heartbeats). */
  #bindLocalTab(browserTabId: number, logicalTabId: string, expectedUrl?: string): void {
    for (const [otherTabId, mappedLogical] of [...this.#localTabToLogical.entries()]) {
      if (mappedLogical === logicalTabId && otherTabId !== browserTabId) {
        this.#localTabToLogical.delete(otherTabId);
        this.#patch({ localMediaSyncedTargetKey: null });
        this.#boundTabExpectedUrl.delete(otherTabId);
        this.#lastMediaObserved.delete(otherTabId);
        void chrome.tabs
          .sendMessage(otherTabId, { type: "slim.page.dispose" } satisfies BgToPageMessage)
          .catch(() => undefined);
      }
    }
    this.#localTabToLogical.set(browserTabId, logicalTabId);
    const resolvedExpected =
      expectedUrl ?? this.#state.tabs.find((t) => t.id === logicalTabId)?.url;
    if (resolvedExpected !== undefined) {
      this.#boundTabExpectedUrl.set(browserTabId, resolvedExpected);
    }
  }

  async #shareTab(
    pinnedTabId?: number,
    pinnedUrl?: string,
    expectedRoomId?: string,
  ): Promise<{ tab: LogicalTabSnapshot; browserTabId: number; url: string }> {
    const roomId = this.#requireRoomId();
    const snapRoomGen = this.#roomTransitionGen;
    if (expectedRoomId !== undefined && roomId !== expectedRoomId) {
      throw new Error("房间已切换，已取消分享");
    }
    const browserTab =
      pinnedTabId !== undefined
        ? await chrome.tabs.get(pinnedTabId)
        : (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0];
    const liveUrl = browserTab?.url;
    if (browserTab?.id === undefined || liveUrl === undefined || !/^https?:\/\//iu.test(liveUrl)) {
      throw new Error("当前页面不是可共享的网页");
    }
    if (pinnedUrl !== undefined && liveUrl !== pinnedUrl) {
      throw new Error("当前标签页已切换，请确认页面后重试");
    }
    if (this.#state.activeRoomId !== roomId) {
      throw new Error("房间已切换，已取消分享");
    }
    const url = liveUrl;

    const existing = this.#state.tabs.find(
      (t) => sameBoundDocumentUrl(t.url, url) && t.closedAtSeq === null,
    );
    if (existing !== undefined) {
      const prevBoundTabId = this.#findLocalTabForLogical(existing.id);
      this.#bindLocalTab(browserTab.id, existing.id);
      this.#patch({ activeLogicalTabId: existing.id });
      await this.#persistLocalSession();
      await this.#sendCurrentPresence(existing.id);
      if (prevBoundTabId !== browserTab.id) {
        // Initialize replacement tab so leader heartbeats / overlays seamlessly hand off
        await this.handleBrowserTabCompleted(browserTab.id, url);
      }
      if (this.#state.useLocalTabGroup) void maybeGroupLocalTab(browserTab.id);
      return { tab: existing, browserTabId: browserTab.id, url };
    }

    const logicalTabId = crypto.randomUUID();
    await this.#submitUserOp(
      {
        type: "tab.create",
        logicalTabId,
        url: canonicalBoundDocumentUrl(url),
        after: null,
        ...(browserTab.title ? { title: browserTab.title.slice(0, 512) } : {}),
      },
      roomId,
    );
    await this.#syncActiveRoom(roomId, false);
    const created = this.#state.tabs.find((t) => t.id === logicalTabId);
    if (created === undefined || this.#state.activeRoomId !== roomId) {
      throw new Error("分享页面未确认，请重试");
    }
    // Re-verify live tab, active room, roomTransitionGen, and logicalTab URL after commit ACK
    const postAckTab = await chrome.tabs.get(browserTab.id).catch(() => null);
    const latestCreated = this.#state.tabs.find((t) => t.id === created.id);
    if (
      postAckTab?.url === undefined ||
      postAckTab.url !== url ||
      this.#state.activeRoomId !== roomId ||
      this.#roomTransitionGen !== snapRoomGen ||
      latestCreated === undefined ||
      !sameBoundDocumentUrl(postAckTab.url, latestCreated.url)
    ) {
      throw new Error("当前标签页或房间已切换，请确认后重试");
    }
    this.#bindLocalTab(browserTab.id, latestCreated.id);
    this.#patch({ activeLogicalTabId: created.id });
    await this.#persistLocalSession();
    await this.#sendCurrentPresence(created.id);
    if (this.#state.useLocalTabGroup) void maybeGroupLocalTab(browserTab.id);
    // Activate page-runtime HUD immediately on already-loaded permitted tabs without waiting for a reload
    const hasPerm = await chrome.permissions
      .contains({ origins: [`${new URL(url).origin}/*`] })
      .catch(() => false);
    if (hasPerm && this.#localTabToLogical.get(browserTab.id) === latestCreated.id) {
      await chrome.scripting
        .executeScript({
          target: { tabId: browserTab.id },
          files: ["content-scripts/page-runtime.js"],
        })
        .catch(() => undefined);
      await this.#initBoundPage(browserTab.id, latestCreated);
    }
    return { tab: created, browserTabId: browserTab.id, url };
  }

  async #reconcileBoundTabsAfterSync(): Promise<void> {
    if (!this.#socket.connected || this.#state.activeRoomId === null) return;
    for (const [tabId, logicalId] of [...this.#localTabToLogical.entries()]) {
      const shared = this.#state.tabs.find((t) => t.id === logicalId);
      if (shared === undefined) continue;
      const liveTab = await chrome.tabs.get(tabId).catch(() => null);
      if (liveTab?.url === undefined) continue;
      if (this.#localTabToLogical.get(tabId) !== logicalId) continue;
      if (
        sameBoundDocumentUrl(liveTab.url, shared.url) ||
        (liveTab.pendingUrl !== undefined && sameBoundDocumentUrl(liveTab.pendingUrl, shared.url))
      ) {
        continue;
      }

      const effectiveUrl = liveTab.pendingUrl ?? liveTab.url;
      const isHttp = /^https?:\/\//iu.test(effectiveUrl);
      let crossOrigin = !isHttp;
      if (isHttp) {
        try {
          crossOrigin = new URL(effectiveUrl).origin !== new URL(shared.url).origin;
        } catch {
          crossOrigin = true;
        }
      }
      if (crossOrigin) {
        // User navigated to non-http(s) or a different origin while offline: unbind & dispose
        this.#localTabToLogical.delete(tabId);
        this.#lastMediaObserved.delete(tabId);
        this.#patch({
          localMediaSyncedTargetKey: null,
          ...(this.#state.activeLogicalTabId === logicalId ? { activeLogicalTabId: null } : {}),
        });
        void chrome.tabs
          .sendMessage(tabId, { type: "slim.page.dispose" } satisfies BgToPageMessage)
          .catch(() => undefined);
        void this.#persistLocalSession();
        continue;
      }

      if (this.#isAuthoritativeLeaderForTab(logicalId)) {
        // Leader navigated same-origin while offline: push tab.navigate once the URL is committed
        // (if still on about:blank with a same-origin pendingUrl, keep binding until navigation commits).
        if (/^https?:\/\//iu.test(liveTab.url)) {
          this.handleBrowserTabUrlChange(tabId, liveTab.url);
        }
      } else if (this.#isPendingLeaderForTab(logicalId)) {
        // Wait for authoritative mediaGroups before deciding leader vs follower
      } else {
        // Confirmed follower: keep binding ONLY if the tab (or its in-flight pendingUrl)
        // matches its saved prior/target episode URL.
        const expectedUrl = this.#boundTabExpectedUrl.get(tabId);
        const matchesExpected =
          expectedUrl !== undefined &&
          (sameBoundDocumentUrl(liveTab.url, expectedUrl) ||
            (liveTab.pendingUrl !== undefined &&
              sameBoundDocumentUrl(liveTab.pendingUrl, expectedUrl)));
        if (!matchesExpected) {
          this.#localTabToLogical.delete(tabId);
          this.#boundTabExpectedUrl.delete(tabId);
          this.#lastMediaObserved.delete(tabId);
          this.#patch({
            localMediaSyncedTargetKey: null,
            ...(this.#state.activeLogicalTabId === logicalId ? { activeLogicalTabId: null } : {}),
          });
          void chrome.tabs
            .sendMessage(tabId, { type: "slim.page.dispose" } satisfies BgToPageMessage)
            .catch(() => undefined);
          void this.#persistLocalSession();
        }
      }
    }
  }

  async #openSharedTab(logicalTabId: string): Promise<number> {
    const inflight = this.#openingTabs.get(logicalTabId);
    if (inflight !== undefined) return inflight;

    const snapRoomId = this.#state.activeRoomId;
    const snapRoomGen = this.#roomTransitionGen;
    const isSameRoomContext = () =>
      snapRoomId !== null &&
      this.#state.activeRoomId === snapRoomId &&
      this.#roomTransitionGen === snapRoomGen;

    const promise = (async () => {
      if (!isSameRoomContext()) throw new Error("已离开房间");
      const tabData = this.#state.tabs.find((t) => t.id === logicalTabId);
      if (tabData === undefined) throw new Error("共享页面不存在");

      for (const [localId, mappedLogical] of this.#localTabToLogical) {
        if (mappedLogical === logicalTabId) {
          try {
            const existing = await chrome.tabs.get(localId);
            if (!isSameRoomContext()) throw new Error("已离开房间");
            // Re-verify binding was not removed (e.g., tab navigated to about:blank/file:) during tabs.get
            if (this.#localTabToLogical.get(localId) !== logicalTabId) {
              continue;
            }
            // Never hijack a tab that is already navigating to an unrelated pendingUrl!
            const pendingMatches =
              typeof existing.pendingUrl === "string" &&
              sameBoundDocumentUrl(existing.pendingUrl, tabData.url);
            if (existing.pendingUrl && !pendingMatches) {
              this.#localTabToLogical.delete(localId);
              this.#boundTabExpectedUrl.delete(localId);
              this.#lastMediaObserved.delete(localId);
              continue;
            }
            if (pendingMatches) {
              this.#boundTabExpectedUrl.set(localId, tabData.url);
              await this.#persistLocalSession();
              if (!isSameRoomContext()) throw new Error("已离开房间");
              if (this.#localTabToLogical.get(localId) !== logicalTabId) continue;
              await chrome.tabs.update(localId, { active: true });
            } else if (existing.url && !sameBoundDocumentUrl(existing.url, tabData.url)) {
              const expectedUrl = this.#boundTabExpectedUrl.get(localId);
              if (expectedUrl === undefined || !sameBoundDocumentUrl(existing.url, expectedUrl)) {
                this.#localTabToLogical.delete(localId);
                this.#boundTabExpectedUrl.delete(localId);
                this.#lastMediaObserved.delete(localId);
                void chrome.tabs
                  .sendMessage(localId, { type: "slim.page.dispose" } satisfies BgToPageMessage)
                  .catch(() => undefined);
                continue;
              }
              this.#boundTabExpectedUrl.set(localId, tabData.url);
              await this.#persistLocalSession();
              if (!isSameRoomContext()) throw new Error("已离开房间");
              if (this.#localTabToLogical.get(localId) !== logicalTabId) continue;
              this.#echoGuard.register(localId, logicalTabId, tabData.url);
              await chrome.tabs.update(localId, { url: tabData.url, active: true });
            } else {
              await chrome.tabs.update(localId, { active: true });
              void this.#initBoundPage(localId, tabData)
                .then(() => this.#pushMediaSyncToFollower(this.#state.mediaGroups))
                .catch(() => undefined);
            }
            if (this.#state.autoplayBlocked) {
              void chrome.tabs
                .sendMessage(localId, {
                  type: "slim.media.prepare-unlock",
                } satisfies BgToPageMessage)
                .catch(() => undefined);
            }
            return localId;
          } catch (err) {
            if (!isSameRoomContext()) throw err;
            this.#localTabToLogical.delete(localId);
          }
        }
      }

      if (!isSameRoomContext()) throw new Error("已离开房间");
      const created = await chrome.tabs.create({ url: tabData.url, active: true });
      if (created.id === undefined) throw new Error("无法打开标签页");
      if (!isSameRoomContext()) return created.id;
      this.#echoGuard.register(created.id, logicalTabId, tabData.url);
      this.#bindLocalTab(created.id, logicalTabId, tabData.url);
      await this.#persistLocalSession();
      if (this.#state.useLocalTabGroup) void maybeGroupLocalTab(created.id);
      return created.id;
    })();

    this.#openingTabs.set(logicalTabId, promise);
    try {
      return await promise;
    } finally {
      this.#openingTabs.delete(logicalTabId);
    }
  }

  async #startWatchingTab(
    pinnedTabId?: number,
    pinnedUrl?: string,
    expectedRoomId?: string,
  ): Promise<void> {
    const roomId = this.#requireRoomId();
    if (expectedRoomId !== undefined && roomId !== expectedRoomId) {
      throw new Error("房间已切换，已取消开始共看");
    }
    const {
      tab: sharedTab,
      browserTabId,
      url,
    } = await this.#shareTab(pinnedTabId, pinnedUrl, roomId);

    await this.#assertPermittedAndInject(browserTabId, url);
    const liveTab = await chrome.tabs.get(browserTabId).catch(() => null);
    if (liveTab?.url !== url || this.#state.activeRoomId !== roomId) {
      throw new Error("当前标签页或房间已切换，请重试");
    }
    const rev = { roomEpoch: this.#state.roomEpoch, tabUpdatedAtSeq: sharedTab.updatedAtSeq };
    const probe = (await chrome.tabs.sendMessage(browserTabId, {
      type: "slim.media.probe",
      logicalTabId: sharedTab.id,
      documentRevision: rev,
      expectedUrl: url,
    } satisfies BgToPageMessage)) as {
      target: MediaTarget | null;
      observed: MediaObservedState | null;
    };

    if (probe?.target == null || probe.observed == null) {
      throw new Error("当前页面未检测到可同步的视频播放器，请先让视频加载出时长");
    }

    await this.#sendCurrentPresence(sharedTab.id);
    const preCreateTab = await chrome.tabs.get(browserTabId).catch(() => null);
    if (
      preCreateTab?.url !== url ||
      this.#state.activeRoomId !== roomId ||
      this.#localTabToLogical.get(browserTabId) !== sharedTab.id
    ) {
      throw new Error("当前标签页或房间已切换，请重试");
    }
    await this.#socket.sendMediaCommand({
      type: "group.create",
      protocolVersion: 1,
      commandId: crypto.randomUUID(),
      roomId,
      target: probe.target,
      observed: probe.observed,
    });

    this.#patch({ localPausedByUser: false, autoplayBlocked: false });
    await this.#initBoundPage(browserTabId, sharedTab, true);
  }

  async #joinPlaybackGroup(groupId: string, expectedLogicalTabId?: string): Promise<void> {
    const group = this.#state.mediaGroups.find((g) => g.playbackGroupId === groupId);
    if (group === undefined) throw new Error("播放组不存在");
    if (
      expectedLogicalTabId !== undefined &&
      group.target !== null &&
      group.target.logicalTabId !== expectedLogicalTabId
    ) {
      throw new Error("播放目标刚刚切换，请重试加入");
    }
    if (group.target !== null) {
      const localTabId = await this.#openSharedTab(group.target.logicalTabId);
      await this.#sendCurrentPresence(group.target.logicalTabId);
      const tab = await chrome.tabs.get(localTabId);
      if (tab.status === "complete" && tab.url && /^https?:\/\//iu.test(tab.url)) {
        await this.handleBrowserTabCompleted(localTabId, tab.url);
      }
      // Re-verify target did not change while opening/preparing tab
      const latestGroup = this.#state.mediaGroups.find((g) => g.playbackGroupId === groupId);
      if (
        expectedLogicalTabId !== undefined &&
        latestGroup?.target !== null &&
        latestGroup?.target !== undefined &&
        latestGroup.target.logicalTabId !== expectedLogicalTabId
      ) {
        throw new Error("播放目标刚刚切换，请重试加入");
      }
    }
    this.#patch({ localPausedByUser: false, autoplayBlocked: false });
    await this.#sendGroupAction("group.join", groupId);
  }

  async #sendGroupAction(
    type: "group.join" | "group.leave" | "group.close" | "group.takeover",
    groupId: string,
  ): Promise<void> {
    const roomId = this.#requireRoomId();
    const group = this.#state.mediaGroups.find((g) => g.playbackGroupId === groupId);
    if (group === undefined) throw new Error("播放组不存在");
    await this.#sendCurrentPresence(group.target?.logicalTabId);
    await this.#socket.sendMediaCommand({
      type,
      protocolVersion: 1,
      commandId: crypto.randomUUID(),
      roomId,
      playbackGroupId: group.playbackGroupId,
      expectedGroupRevision: group.groupRevision,
    });
  }

  async #transferLeader(
    groupId: string,
    targetUserId: string,
    targetDeviceId: string,
  ): Promise<void> {
    const roomId = this.#requireRoomId();
    const group = this.#state.mediaGroups.find((g) => g.playbackGroupId === groupId);
    if (group === undefined) throw new Error("播放组不存在");
    const targetMember = group.members.find(
      (m) => m.userId === targetUserId && m.activeDeviceId === targetDeviceId && m.online,
    );
    if (targetMember === undefined) {
      throw new Error("对方已离开当前播放组");
    }
    await this.#sendCurrentPresence(group.target?.logicalTabId);
    await this.#socket.sendMediaCommand({
      type: "group.transfer-leader",
      protocolVersion: 1,
      commandId: crypto.randomUUID(),
      roomId,
      playbackGroupId: group.playbackGroupId,
      expectedGroupRevision: group.groupRevision,
      targetUserId,
      targetDeviceId,
    });
  }

  async #sendDanmakuFromSidepanel(rawText: string): Promise<void> {
    const activeTab = this.#state.activeLogicalTabId
      ? this.#state.tabs.find((t) => t.id === this.#state.activeLogicalTabId)
      : undefined;
    const myGroupTab = this.#findMyGroupSharedTab();
    const target = activeTab ?? myGroupTab ?? this.#state.tabs[0];
    if (target === undefined) throw new Error("请先共享一个页面后再发弹幕");
    await this.#sendDanmakuToLogicalTab(target, rawText);
  }

  async #sendDanmakuForTab(
    tabId: number,
    rawText: string,
    pageRevision: DocumentRevision,
  ): Promise<void> {
    const logicalId = this.#localTabToLogical.get(tabId);
    const target = logicalId ? this.#state.tabs.find((t) => t.id === logicalId) : undefined;
    if (target === undefined) return;
    if (
      pageRevision.roomEpoch !== this.#state.roomEpoch ||
      pageRevision.tabUpdatedAtSeq > target.updatedAtSeq
    ) {
      return;
    }
    await this.#sendDanmakuToLogicalTab(target, rawText, pageRevision);
  }

  async #sendDanmakuToLogicalTab(
    targetTab: LogicalTabSnapshot,
    rawText: string,
    documentRevision: DocumentRevision = {
      roomEpoch: this.#state.roomEpoch,
      tabUpdatedAtSeq: targetTab.updatedAtSeq,
    },
  ): Promise<void> {
    const roomId = this.#requireRoomId();
    const text = truncateCodePoints(rawText.trim(), 120);
    if (text.length === 0) return;
    await this.#sendCurrentPresence(targetTab.id);
    await this.#socket.sendDanmaku({
      type: "danmaku.send",
      protocolVersion: 1,
      roomId,
      messageId: crypto.randomUUID(),
      logicalTabId: targetTab.id,
      documentRevision,
      frameKey: "top",
      text,
    });
  }

  async #togglePenOnTab(
    pinnedTabId?: number,
    pinnedUrl?: string,
    expectedRoomId?: string,
  ): Promise<void> {
    const roomId = this.#requireRoomId();
    if (expectedRoomId !== undefined && roomId !== expectedRoomId) {
      throw new Error("房间已切换，请重试开启画笔");
    }
    if (pinnedTabId === undefined || pinnedUrl === undefined) {
      throw new Error("请先切换到已共享的网页标签");
    }
    const logicalId = this.#localTabToLogical.get(pinnedTabId);
    const sharedTab = logicalId ? this.#state.tabs.find((t) => t.id === logicalId) : undefined;
    if (sharedTab === undefined) {
      throw new Error("当前标签页尚未共享到房间，请先点击「+ 分享当前页」");
    }
    await this.#assertPermittedAndInject(pinnedTabId, pinnedUrl);
    const liveTab = await chrome.tabs.get(pinnedTabId).catch(() => null);
    if (liveTab?.url !== pinnedUrl || this.#state.activeRoomId !== roomId) {
      throw new Error("当前标签页或房间已切换，请重试");
    }
    await this.#initBoundPage(pinnedTabId, sharedTab);
    await chrome.tabs
      .sendMessage(pinnedTabId, { type: "slim.pen.toggle" } satisfies BgToPageMessage)
      .catch(() => undefined);
  }

  async #sendPointerPing(
    tabId: number,
    x: number,
    y: number,
    isMediaRect: boolean,
    documentRevision: DocumentRevision,
    mediaHint: { provider: MediaProvider; mediaKey: string } | undefined,
    viewportWidth: number,
    viewportHeight: number,
  ): Promise<void> {
    const session = this.#session;
    const roomId = this.#state.activeRoomId;
    if (session === null || roomId === null || !this.#socket.connected) return;
    const logicalId = this.#localTabToLogical.get(tabId);
    const sharedTab = logicalId ? this.#state.tabs.find((t) => t.id === logicalId) : undefined;
    if (sharedTab === undefined) return;
    if (
      documentRevision.roomEpoch !== this.#state.roomEpoch ||
      documentRevision.tabUpdatedAtSeq !== sharedTab.updatedAtSeq
    ) {
      return; // Stale page revision — reject mislabeled annotation
    }

    const nowWall = Date.now();
    const nowPerf = performance.now();
    const revisionKey = `${this.#state.roomEpoch}:${sharedTab.updatedAtSeq}`;
    const resolvedMedia = mediaHint ?? this.#lastMediaObserved.get(tabId)?.target;
    if (isMediaRect && resolvedMedia === undefined) {
      return; // Never downgrade media-relative coordinates to viewport coordinates
    }
    const anchor =
      isMediaRect && resolvedMedia !== undefined
        ? buildMediaPointerAnchor(
            { provider: resolvedMedia.provider, mediaKey: resolvedMedia.mediaKey },
            x,
            y,
          )
        : null;

    const docChanged =
      this.#myPointerLease === null ||
      this.#myPointerLease.logicalTabId !== sharedTab.id ||
      this.#myPointerLease.revisionKey !== revisionKey;
    const needsLease =
      docChanged || anchor !== null || nowPerf >= this.#myPointerLease!.localExpiresAt;

    if (needsLease) {
      if (this.#leaseInFlight !== null) return; // single-flight lease
      const leaseId = docChanged ? crypto.randomUUID() : this.#myPointerLease!.leaseId;
      let leaseOk = false;
      this.#leaseInFlight = (async () => {
        try {
          const ack = await this.#socket.sendPointerLease({
            type: "pointer.lease",
            protocolVersion: 1,
            roomId,
            deviceId: session.deviceId,
            leaseId,
            logicalTabId: sharedTab.id,
            documentRevision: {
              roomEpoch: this.#state.roomEpoch,
              tabUpdatedAtSeq: sharedTab.updatedAtSeq,
            },
            anchor,
          });
          if (ack.accepted && ack.expiresAt !== null) {
            leaseOk = true;
            this.#myPointerLease = {
              leaseId,
              logicalTabId: sharedTab.id,
              revisionKey,
              seq: docChanged ? 0 : (this.#myPointerLease?.seq ?? 0),
              localExpiresAt: performance.now() + 2_200,
            };
          } else {
            this.#myPointerLease = null;
          }
        } catch {
          this.#myPointerLease = null;
        } finally {
          this.#leaseInFlight = null;
        }
      })();
      await this.#leaseInFlight;
      if (!leaseOk || anchor !== null) return;
    }

    if (
      this.#myPointerLease === null ||
      this.#myPointerLease.logicalTabId !== sharedTab.id ||
      this.#myPointerLease.revisionKey !== revisionKey
    ) {
      return;
    }
    this.#myPointerLease.seq += 1;
    this.#socket.sendPointerFrame({
      type: "pointer.frame",
      protocolVersion: 1,
      roomId,
      leaseId: this.#myPointerLease.leaseId,
      seq: this.#myPointerLease.seq,
      xQuantized: Math.max(0, Math.min(4_095, Math.round(x * 4_095))),
      yQuantized: Math.max(0, Math.min(4_095, Math.round(y * 4_095))),
      viewport: {
        widthBucket: Math.max(1, Math.min(64, Math.ceil(viewportWidth / 160))),
        heightBucket: Math.max(1, Math.min(64, Math.ceil(viewportHeight / 160))),
      },
      sentAtClientMs: nowWall,
    });
  }

  #sendStrokePreview(
    tabId: number,
    msg: Extract<PageToBgMessage, { type: "slim.pen.stroke" }>,
  ): void {
    const roomId = this.#state.activeRoomId;
    if (roomId === null || !this.#socket.connected) return;
    const logicalId = this.#localTabToLogical.get(tabId);
    const sharedTab = logicalId ? this.#state.tabs.find((t) => t.id === logicalId) : undefined;
    if (sharedTab === undefined || msg.points.length === 0) return;
    if (
      msg.documentRevision.roomEpoch !== this.#state.roomEpoch ||
      msg.documentRevision.tabUpdatedAtSeq !== sharedTab.updatedAtSeq
    ) {
      return; // Stale page revision — reject mislabeled stroke
    }
    const resolvedMedia = msg.media ?? this.#lastMediaObserved.get(tabId)?.target;
    if (msg.isMediaRect && resolvedMedia === undefined) {
      return; // Never downgrade media-relative stroke to document/viewport anchor
    }
    const mediaTarget = msg.isMediaRect ? resolvedMedia : undefined;
    const anchor =
      mediaTarget !== undefined
        ? {
            type: "media" as const,
            provider: mediaTarget.provider,
            mediaKey: mediaTarget.mediaKey,
          }
        : {
            type: "document" as const,
            layoutSignature: {
              widthCssPx: Math.max(1, msg.layoutWidth),
              heightCssPx: Math.max(1, msg.layoutHeight),
            },
          };
    this.#socket.sendStrokePreview({
      type: "stroke.preview.update",
      protocolVersion: 1,
      previewId: msg.previewId,
      roomId,
      logicalTabId: sharedTab.id,
      documentRevision: {
        roomEpoch: this.#state.roomEpoch,
        tabUpdatedAtSeq: sharedTab.updatedAtSeq,
      },
      frameKey: "top",
      anchor,
      points: msg.points.slice(0, 512),
      rgb: msg.rgb,
      width: Math.max(1, Math.min(32, msg.width)),
    });
  }

  #sendStrokePreviewClear(tabId: number, previewId: string): void {
    const roomId = this.#state.activeRoomId;
    if (roomId === null || !this.#socket.connected) return;
    const logicalId = this.#localTabToLogical.get(tabId);
    const sharedTab = logicalId ? this.#state.tabs.find((t) => t.id === logicalId) : undefined;
    if (sharedTab === undefined) return;
    this.#socket.sendStrokePreviewClear({
      type: "stroke.preview.clear",
      protocolVersion: 1,
      previewId,
      roomId,
      logicalTabId: sharedTab.id,
      documentRevision: {
        roomEpoch: this.#state.roomEpoch,
        tabUpdatedAtSeq: sharedTab.updatedAtSeq,
      },
      frameKey: "top",
    });
  }

  /**
   * MV3 compliant: SW ONLY checks chrome.permissions.contains (Sidepanel requests during user click).
   * Never swallows executeScript errors.
   */
  async #assertPermittedAndInject(tabId: number, pageUrl: string): Promise<void> {
    const originPattern = `${new URL(pageUrl).origin}/*`;
    const hasPerm = await chrome.permissions.contains({ origins: [originPattern] });
    if (!hasPerm) {
      throw new Error("需要先授予当前网站联动权限，请再点一次确认授权");
    }
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["content-scripts/page-runtime.js"],
    });
  }

  async #initBoundPage(
    tabId: number,
    sharedTab: LogicalTabSnapshot,
    forceLeader?: boolean,
  ): Promise<void> {
    if (this.#localTabToLogical.get(tabId) !== sharedTab.id) return;
    const liveTab = await chrome.tabs.get(tabId).catch(() => null);
    if (
      liveTab?.url === undefined ||
      !sameBoundDocumentUrl(liveTab.url, sharedTab.url) ||
      this.#localTabToLogical.get(tabId) !== sharedTab.id
    ) {
      return; // Never stamp a new document revision onto a tab still showing a different document
    }
    const latestShared = this.#state.tabs.find((t) => t.id === sharedTab.id);
    if (latestShared === undefined || latestShared.updatedAtSeq !== sharedTab.updatedAtSeq) {
      return;
    }
    const session = this.#session;
    const group = this.#state.mediaGroups.find(
      (g) =>
        g.target?.logicalTabId === sharedTab.id &&
        g.members.some((m) => m.activeDeviceId === session?.deviceId),
    );
    const isLeader =
      forceLeader ?? (session !== null && group?.leaderDeviceId === session.deviceId);
    const leaderName =
      group?.members.find((m) => m.activeDeviceId === group.leaderDeviceId)?.displayName ??
      session?.account.displayName ??
      "领播";
    const prevExpected = this.#boundTabExpectedUrl.get(tabId);
    this.#boundTabExpectedUrl.set(tabId, sharedTab.url);
    if (prevExpected !== sharedTab.url) {
      void this.#persistLocalSession();
    }
    const initMsg: BgToPageMessage = {
      type: "slim.page.init",
      logicalTabId: sharedTab.id,
      documentRevision: {
        roomEpoch: this.#state.roomEpoch,
        tabUpdatedAtSeq: sharedTab.updatedAtSeq,
      },
      isLeader,
      ...(group ? { playbackGroupId: group.playbackGroupId } : {}),
      leaderName,
      memberCount: Math.max(1, this.#uniqueMemberCount()),
      expectedUrl: sharedTab.url,
    };
    try {
      await chrome.tabs.sendMessage(tabId, initMsg);
    } catch {
      // Runtime missing (e.g. after offline hard navigation): inject into the verified permitted document and retry once
      let hasPerm: boolean;
      try {
        hasPerm = await chrome.permissions.contains({
          origins: [`${new URL(sharedTab.url).origin}/*`],
        });
      } catch {
        hasPerm = false;
      }
      if (!hasPerm || this.#localTabToLogical.get(tabId) !== sharedTab.id) return;
      const recheckTab = await chrome.tabs.get(tabId).catch(() => null);
      const recheckShared = this.#state.tabs.find((t) => t.id === sharedTab.id);
      if (
        recheckTab?.url === undefined ||
        !sameBoundDocumentUrl(recheckTab.url, sharedTab.url) ||
        this.#localTabToLogical.get(tabId) !== sharedTab.id ||
        recheckShared === undefined ||
        recheckShared.updatedAtSeq !== sharedTab.updatedAtSeq
      ) {
        return;
      }
      await chrome.scripting
        .executeScript({ target: { tabId }, files: ["content-scripts/page-runtime.js"] })
        .catch(() => undefined);
      await chrome.tabs.sendMessage(tabId, initMsg).catch(() => undefined);
    }
  }

  /**
   * Exhaustive 5-op reducer matching packages/domain/src/reducer.ts.
   * Returns true if a gap/epoch mismatch requires resync.
   */
  #applyCommittedOp(op: CommittedOperation): boolean {
    if (op.roomId !== this.#state.activeRoomId) return false;
    if (op.roomEpoch === this.#state.roomEpoch && op.serverSeq <= this.#state.serverSeq) {
      return false;
    }
    if (
      op.roomEpoch !== this.#state.roomEpoch ||
      (this.#hasConfirmedSnapshot && op.serverSeq > this.#state.serverSeq + 1)
    ) {
      return true;
    }

    const operation = op.operation;
    switch (operation.type) {
      case "tab.create": {
        const next: LogicalTabSnapshot = {
          id: operation.logicalTabId,
          url: operation.url,
          ...(operation.title === undefined ? {} : { title: operation.title }),
          ...(operation.favIconUrl === undefined ? {} : { favIconUrl: operation.favIconUrl }),
          createdAtSeq: op.serverSeq,
          updatedAtSeq: op.serverSeq,
          closedAtSeq: null,
        };
        const filteredOrder = this.#state.order.filter((id) => id !== next.id);
        const afterIdx = operation.after !== null ? filteredOrder.indexOf(operation.after) : -1;
        if (afterIdx >= 0) {
          filteredOrder.splice(afterIdx + 1, 0, next.id);
        } else {
          filteredOrder.push(next.id);
        }
        this.#patch({
          serverSeq: op.serverSeq,
          tabs: [...this.#state.tabs.filter((t) => t.id !== next.id), next],
          order: filteredOrder,
        });
        break;
      }
      case "tab.close": {
        const boundTabId = this.#findLocalTabForLogical(operation.logicalTabId);
        if (boundTabId !== null) {
          // Dispose page runtime and unbind locally — NEVER close the user's browser tab!
          this.#localTabToLogical.delete(boundTabId);
          void chrome.tabs
            .sendMessage(boundTabId, { type: "slim.page.dispose" } satisfies BgToPageMessage)
            .catch(() => undefined);
        }
        this.#patch({
          serverSeq: op.serverSeq,
          tabs: this.#state.tabs.filter((t) => t.id !== operation.logicalTabId),
          order: this.#state.order.filter((id) => id !== operation.logicalTabId),
          activeLogicalTabId:
            this.#state.activeLogicalTabId === operation.logicalTabId
              ? null
              : this.#state.activeLogicalTabId,
        });
        break;
      }
      case "tab.navigate": {
        const targetLogicalId = operation.logicalTabId;
        const nextTabs = this.#state.tabs.map((t) =>
          t.id === targetLogicalId ? { ...t, url: operation.url, updatedAtSeq: op.serverSeq } : t,
        );
        this.#patch({ serverSeq: op.serverSeq, tabs: nextTabs });
        const updatedTab = nextTabs.find((t) => t.id === targetLogicalId);
        const boundTabId = this.#findLocalTabForLogical(targetLogicalId);
        if (boundTabId !== null && updatedTab !== undefined) {
          if (op.deviceId === this.#session?.deviceId) {
            // Refresh page revision & presence without hardcoding leader role;
            // if leader already navigated again before this commit landed (e.g. B -> A), reconcile live URL.
            void chrome.tabs
              .get(boundTabId)
              .then((live) => {
                if (this.#localTabToLogical.get(boundTabId) !== targetLogicalId) return;
                const livePendingMatches =
                  typeof live.pendingUrl === "string" &&
                  sameBoundDocumentUrl(live.pendingUrl, updatedTab.url);
                if (
                  live.url &&
                  /^https?:\/\//iu.test(live.url) &&
                  !sameBoundDocumentUrl(live.url, updatedTab.url) &&
                  !livePendingMatches
                ) {
                  if (this.#isAuthoritativeLeaderForTab(targetLogicalId)) {
                    this.handleBrowserTabUrlChange(boundTabId, live.url);
                  }
                } else if (live.url && sameBoundDocumentUrl(live.url, updatedTab.url)) {
                  void this.#initBoundPage(boundTabId, updatedTab);
                }
              })
              .catch(() => {
                void this.#initBoundPage(boundTabId, updatedTab);
              });
            void this.#sendCurrentPresence(updatedTab.id);
          } else {
            const leaderGroup = this.#state.mediaGroups.find(
              (g) => g.target?.logicalTabId === targetLogicalId,
            );
            const leaderName =
              leaderGroup?.members.find((m) => m.activeDeviceId === leaderGroup.leaderDeviceId)
                ?.displayName ?? "领播者";
            void chrome.tabs
              .get(boundTabId)
              .then((live) => {
                if (this.#localTabToLogical.get(boundTabId) !== targetLogicalId) return;
                if (live.url && sameBoundDocumentUrl(live.url, updatedTab.url)) {
                  // Follower is already showing the committed URL (e.g. leader returned A -> B -> A):
                  // reinitialize with the new revision and resume playback sync immediately.
                  void this.#initBoundPage(boundTabId, updatedTab)
                    .then(() => this.#pushMediaSyncToFollower(this.#state.mediaGroups))
                    .catch(() => undefined);
                } else {
                  void chrome.tabs
                    .sendMessage(boundTabId, {
                      type: "slim.hud.episode-prompt",
                      leaderName,
                      logicalTabId: targetLogicalId,
                    } satisfies BgToPageMessage)
                    .catch(() => undefined);
                }
              })
              .catch(() => undefined);
          }
        }
        break;
      }
      case "tab.move": {
        // Matches packages/domain/src/order.ts moveBetween(): prefer present successor over predecessor.
        const nextOrder = this.#state.order.filter((id) => id !== operation.logicalTabId);
        let inserted = false;
        if (operation.successor !== null) {
          const idx = nextOrder.indexOf(operation.successor);
          if (idx !== -1) {
            nextOrder.splice(idx, 0, operation.logicalTabId);
            inserted = true;
          }
        }
        if (!inserted && operation.predecessor !== null) {
          const idx = nextOrder.indexOf(operation.predecessor);
          if (idx !== -1) {
            nextOrder.splice(idx + 1, 0, operation.logicalTabId);
            inserted = true;
          }
        }
        if (!inserted) {
          nextOrder.push(operation.logicalTabId);
        }
        this.#patch({ serverSeq: op.serverSeq, order: nextOrder });
        break;
      }
      case "tab.updateMetadata": {
        const nextTabs = this.#state.tabs.map((t) =>
          t.id === operation.logicalTabId
            ? {
                ...t,
                ...(operation.title === undefined ? {} : { title: operation.title }),
                ...(operation.favIconUrl === undefined ? {} : { favIconUrl: operation.favIconUrl }),
                updatedAtSeq: op.serverSeq,
              }
            : t,
        );
        this.#patch({ serverSeq: op.serverSeq, tabs: nextTabs });
        const updatedTab = nextTabs.find((t) => t.id === operation.logicalTabId);
        const boundTabId = this.#findLocalTabForLogical(operation.logicalTabId);
        if (boundTabId !== null && updatedTab !== undefined) {
          void this.#initBoundPage(boundTabId, updatedTab);
          if (
            this.#state.activeLogicalTabId === updatedTab.id ||
            this.#state.mediaGroups.some(
              (g) =>
                g.leaderDeviceId === this.#session?.deviceId &&
                g.target?.logicalTabId === updatedTab.id,
            )
          ) {
            void this.#sendCurrentPresence(updatedTab.id);
          }
        }
        break;
      }
    }
    void this.#persistLocalSession();
    return false;
  }

  #onMediaGroups(snapshot: MediaGroupsSnapshotMessage, connGen: number): void {
    if (snapshot.roomId !== this.#state.activeRoomId) return;
    const prevGroups = this.#state.mediaGroups;
    const wasAuthoritative = this.#mediaGroupsConnGen === connGen;
    this.#mediaGroupsConnGen = connGen;
    const mine = (g: PlaybackGroupSnapshot) =>
      g.members.some((m) => m.activeDeviceId === this.#session?.deviceId);
    const nextGroup = snapshot.groups.find(mine);
    const carry =
      wasAuthoritative &&
      nextGroup?.leaderDeviceId !== this.#session?.deviceId &&
      continuousFollow(prevGroups.find(mine), nextGroup);
    this.#patch({
      mediaGroups: snapshot.groups,
      localMediaSyncedTargetKey: carry ? this.#state.localMediaSyncedTargetKey : null,
    });
    this.#recomputeNotice();

    const previousGroup = prevGroups.find(mine);
    if (previousGroup?.playbackGroupId !== nextGroup?.playbackGroupId) {
      const ids = new Set([previousGroup?.target?.logicalTabId, nextGroup?.target?.logicalTabId]);
      for (const id of ids) {
        const tab = id && this.#state.tabs.find((t) => t.id === id);
        if (!tab) continue;
        const tabId = this.#findLocalTabForLogical(tab.id);
        if (tabId !== null) void this.#initBoundPage(tabId, tab);
      }
    }

    // Refresh page isLeader whenever leader role changes
    let leaderChanged = false;
    for (const g of snapshot.groups) {
      const prev = prevGroups.find((p) => p.playbackGroupId === g.playbackGroupId);
      if (prev?.leaderDeviceId !== g.leaderDeviceId && g.target !== null) {
        leaderChanged = true;
        const tabId = this.#findLocalTabForLogical(g.target.logicalTabId);
        const shared = this.#state.tabs.find((t) => t.id === g.target!.logicalTabId);
        if (tabId !== null && shared !== undefined) {
          void this.#initBoundPage(tabId, shared);
        }
      }
    }
    const groupRemoved = prevGroups.some(
      (p) => !snapshot.groups.some((g) => g.playbackGroupId === p.playbackGroupId),
    );
    this.#restoredLeaderLogicalTabIds.clear();
    if (
      !wasAuthoritative ||
      leaderChanged ||
      groupRemoved ||
      (prevGroups.length === 0 && snapshot.groups.length > 0) ||
      (prevGroups.length > 0 && snapshot.groups.length === 0)
    ) {
      void this.#persistLocalSession();
      void this.#reconcileBoundTabsAfterSync();
    }

    void this.#pushMediaSyncToFollower(snapshot.groups);
  }

  #observationAge(group: PlaybackGroupSnapshot): number {
    if (
      this.#clockAnchorServerMs === null ||
      this.#clockAnchorPerfMs === null ||
      group.observedAtServerMs === null
    )
      return Infinity;
    const now =
      this.#clockAnchorServerMs + Math.max(0, performance.now() - this.#clockAnchorPerfMs);
    return Math.max(0, Math.min(10000, now - group.observedAtServerMs));
  }

  async #pushMediaSyncToFollower(groups: readonly PlaybackGroupSnapshot[]): Promise<void> {
    const session = this.#session;
    // Keep delivering leader updates even when autoplayBlocked so the unlock dialog reflects latest position/pause
    if (
      session === null ||
      this.#state.localPausedByUser ||
      !this.#socket.connected ||
      this.#mediaGroupsConnGen !== this.#socket.generation
    )
      return;
    const myGroup = groups.find(
      (g) =>
        g.target !== null &&
        g.observed !== null &&
        g.leaderDeviceId !== session.deviceId &&
        g.members.some((m) => m.activeDeviceId === session.deviceId),
    );
    if (myGroup?.target == null || myGroup.observed == null) return;

    const targetTabId = this.#findLocalTabForLogical(myGroup.target.logicalTabId);
    if (targetTabId === null) return;

    const leaderName =
      myGroup.members.find((m) => m.activeDeviceId === myGroup.leaderDeviceId)?.displayName ??
      "领播者";
    const ageMs = this.#observationAge(myGroup);
    if (ageMs >= MEDIA_SAMPLE_TTL_MS) return;
    await chrome.tabs
      .sendMessage(targetTabId, {
        type: "slim.media.sync",
        groupId: myGroup.playbackGroupId,
        target: myGroup.target,
        leaderObserved: myGroup.observed,
        ageMs,
        leaderName,
        isGrace: myGroup.status === "LEADER_GRACE",
      } satisfies BgToPageMessage)
      .catch(() => undefined);
  }

  async #maybeSendLeaderHeartbeat(
    tabId: number,
    target: MediaTarget,
    observed: MediaObservedState,
  ): Promise<void> {
    const session = this.#session;
    const roomId = this.#state.activeRoomId;
    if (session === null || roomId === null || !this.#socket.connected) return;
    const myLeadGroup = this.#state.mediaGroups.find(
      (g) =>
        g.leaderDeviceId === session.deviceId && g.target?.logicalTabId === target.logicalTabId,
    );
    if (myLeadGroup === undefined) return;

    // If leader switched part/quality so target changed, send group.switch-target!
    const currentTarget = myLeadGroup.target;
    const targetChanged =
      currentTarget === null ||
      currentTarget.documentRevision.tabUpdatedAtSeq !== target.documentRevision.tabUpdatedAtSeq ||
      currentTarget.mediaKey !== target.mediaKey ||
      currentTarget.durationMs !== target.durationMs;

    try {
      if (targetChanged) {
        await this.#sendCurrentPresence(target.logicalTabId);
        await this.#socket.sendMediaCommand({
          type: "group.switch-target",
          protocolVersion: 1,
          commandId: crypto.randomUUID(),
          roomId,
          playbackGroupId: myLeadGroup.playbackGroupId,
          expectedGroupRevision: myLeadGroup.groupRevision,
          target,
          observed,
        });
        return;
      }

      await this.#socket.sendMediaHeartbeat({
        type: "media.heartbeat",
        protocolVersion: 1,
        roomId,
        playbackGroupId: myLeadGroup.playbackGroupId,
        groupRevision: myLeadGroup.groupRevision,
        target,
        ...observed,
      });
    } catch (err) {
      if (err instanceof AckRejectedError && err.code === "DOCUMENT_UNAUTHORIZED") {
        const shared = this.#state.tabs.find((t) => t.id === target.logicalTabId);
        if (shared !== undefined) void this.#initBoundPage(tabId, shared);
        void this.#sendCurrentPresence(target.logicalTabId);
      } else if (err instanceof AckRejectedError && err.code === "TARGET_MISMATCH") {
        const shared = this.#state.tabs.find((t) => t.id === target.logicalTabId);
        if (shared !== undefined) void this.#initBoundPage(tabId, shared);
      }
    }
  }

  #onPresenceSnapshot(snapshot: PresenceSnapshotV2Message): void {
    if (snapshot.roomId !== this.#state.activeRoomId) return;
    this.#presenceSeq = snapshot.presenceSeq;
    this.#patch({
      peers: snapshot.presences.map((p) => ({
        userId: p.userId,
        displayName: p.displayName,
        deviceId: p.deviceId,
        logicalTabId: p.logicalTabId,
      })),
    });
  }

  #onPresenceDelta(delta: PresenceDeltaMessage): void {
    if (delta.roomId !== this.#state.activeRoomId) return;
    if (delta.fromPresenceSeq !== this.#presenceSeq) {
      void this.#syncActiveRoom(delta.roomId, false);
      return;
    }
    let next = [...this.#state.peers];
    for (const change of delta.changes) {
      if (change.kind === "REMOVE") {
        next = next.filter((p) => !(p.userId === change.userId && p.deviceId === change.deviceId));
      } else {
        const rec = change.presence;
        next = [
          ...next.filter((p) => !(p.userId === rec.userId && p.deviceId === rec.deviceId)),
          {
            userId: rec.userId,
            displayName: rec.displayName,
            deviceId: rec.deviceId,
            logicalTabId: rec.logicalTabId,
          },
        ];
      }
    }
    this.#presenceSeq = delta.toPresenceSeq;
    this.#patch({ peers: next });
  }

  #onDanmaku(event: DanmakuEventMessage): void {
    if (event.roomId !== this.#state.activeRoomId) return;
    const recentDanmaku = [...this.#state.recentDanmaku.slice(-29), event];
    this.#patch({ recentDanmaku });
    // Strict tab isolation: ONLY deliver to the explicitly bound shared tab (NEVER private activeTabId!)
    const tabId = this.#findLocalTabForLogical(event.logicalTabId);
    if (tabId !== null) {
      void chrome.tabs
        .sendMessage(tabId, {
          type: "slim.danmaku.show",
          text: event.text,
          senderName: event.sender.displayName,
          documentRevision: event.documentRevision,
        } satisfies BgToPageMessage)
        .catch(() => undefined);
    }
  }

  #onPointerFrame(frame: PointerFrameEvent): void {
    if (frame.roomId !== this.#state.activeRoomId) return;
    if (frame.deviceId === this.#session?.deviceId) return;
    const lease = this.#remoteLeases.get(frame.leaseId);
    if (lease === undefined) return;
    const tabId = this.#findLocalTabForLogical(lease.logicalTabId);
    if (tabId === null) return;
    void chrome.tabs
      .sendMessage(tabId, {
        type: "slim.pointer.remote",
        key: `${frame.userId}:${frame.deviceId}`,
        displayName: lease.displayName,
        color: lease.color,
        x: frame.xQuantized / 4_095,
        y: frame.yQuantized / 4_095,
        isMediaRect: false,
        documentRevision: lease.documentRevision,
      } satisfies BgToPageMessage)
      .catch(() => undefined);
  }

  #onPointerLeaseClear(clear: PointerLeaseClear): void {
    const lease = this.#remoteLeases.get(clear.leaseId);
    this.#remoteLeases.delete(clear.leaseId);
    const tabId = lease ? this.#findLocalTabForLogical(lease.logicalTabId) : null;
    if (tabId !== null) {
      void chrome.tabs
        .sendMessage(tabId, {
          type: "slim.pointer.clear",
          key: `${clear.userId}:${clear.deviceId}`,
        } satisfies BgToPageMessage)
        .catch(() => undefined);
    }
  }

  #onStrokePreview(event: StrokePreviewEventMessage): void {
    if (event.roomId !== this.#state.activeRoomId) return;
    if (event.sender.deviceId === this.#session?.deviceId) return;
    const tabId = this.#findLocalTabForLogical(event.logicalTabId);
    if (tabId === null) return;
    const isMediaRect = event.anchor.type === "media";
    const mediaKey = event.anchor.type === "media" ? event.anchor.mediaKey : undefined;
    const layout = event.anchor.type === "document" ? event.anchor.layoutSignature : undefined;
    void chrome.tabs
      .sendMessage(tabId, {
        type: "slim.pen.remote",
        previewId: event.previewId,
        senderName: event.sender.displayName,
        points: event.points,
        rgb: event.rgb,
        width: event.width,
        isMediaRect,
        documentRevision: event.documentRevision,
        ...(mediaKey ? { mediaKey } : {}),
        ...(layout ? { layoutWidth: layout.widthCssPx, layoutHeight: layout.heightCssPx } : {}),
      } satisfies BgToPageMessage)
      .catch(() => undefined);
  }

  #onStrokePreviewClear(clear: StrokePreviewClearMessage): void {
    if (clear.roomId !== this.#state.activeRoomId) return;
    const tabId = this.#findLocalTabForLogical(clear.logicalTabId);
    if (tabId !== null) {
      void chrome.tabs
        .sendMessage(tabId, {
          type: "slim.pen.remote-clear",
          previewId: clear.previewId,
        } satisfies BgToPageMessage)
        .catch(() => undefined);
    }
  }

  #recomputeNotice(): void {
    const s = this.#state;
    const session = this.#session;
    let next: StageNotice | null = s.notice?.kind === "ERROR" ? s.notice : null;

    const myGroup =
      session !== null
        ? s.mediaGroups.find((g) => g.members.some((m) => m.activeDeviceId === session.deviceId))
        : undefined;

    if (s.autoplayBlocked) {
      next = {
        kind: "AUTOPLAY_BLOCKED",
        text: "浏览器拦住了自动播放，请到视频画面上点一下「一起播」",
        ...(myGroup?.target ? { logicalTabId: myGroup.target.logicalTabId } : {}),
      };
    } else if (myGroup?.status === "LEADER_GRACE") {
      next = {
        kind: "LEADER_OFFLINE",
        text: "领播暂时离线，等待原领播重连",
        groupId: myGroup.playbackGroupId,
      };
    } else if (
      myGroup?.target != null &&
      s.activeLogicalTabId !== null &&
      s.activeLogicalTabId !== myGroup.target.logicalTabId
    ) {
      next = {
        kind: "BEHIND_OR_DIFFERENT_PART",
        text: "你当前不在一起看的页面",
        logicalTabId: myGroup.target.logicalTabId,
      };
    } else if (myGroup !== undefined && s.localPausedByUser) {
      next = {
        kind: "LOCAL_PAUSED",
        text: "你先暂停了自己看，随时可回到大家进度",
        groupId: myGroup.playbackGroupId,
      };
    } else if (s.reconnecting && s.activeRoomId !== null) {
      next = { kind: "RECONNECTING", text: "网络开小差，正在重连，你可以继续看" };
    }

    if (JSON.stringify(next) !== JSON.stringify(s.notice)) {
      this.#patch({ notice: next });
    }
  }

  #persistLocalSession(): Promise<void> {
    const session = this.#session;
    if (session === null) return Promise.resolve();
    const bindings: Record<string, string> = {};
    const expectedUrls: Record<string, string> = {};
    for (const [k, v] of this.#localTabToLogical) {
      bindings[String(k)] = v;
      const exp = this.#boundTabExpectedUrl.get(k);
      if (exp !== undefined) expectedUrls[String(k)] = exp;
    }
    const leaderLogicalTabIds =
      this.#socket.connected && this.#mediaGroupsConnGen === this.#socket.generation
        ? [
            ...new Set(
              this.#state.mediaGroups
                .filter((g) => g.leaderDeviceId === session.deviceId && g.target != null)
                .map((g) => g.target!.logicalTabId),
            ),
          ]
        : [...this.#restoredLeaderLogicalTabIds];
    return saveSessionSnapshot({
      v: 1,
      serverOrigin: session.serverOrigin,
      userId: session.account.id,
      deviceId: session.deviceId,
      activeRoomId: this.#state.activeRoomId,
      roomEpoch: this.#state.roomEpoch,
      serverSeq: this.#state.serverSeq,
      hasConfirmedSnapshot: this.#hasConfirmedSnapshot,
      tabs: this.#state.tabs,
      order: this.#state.order,
      localTabToLogical: bindings,
      pendingOps: this.#pendingOps,
      useLocalTabGroup: this.#state.useLocalTabGroup,
      localPausedByUser: this.#state.localPausedByUser,
      leaderLogicalTabIds,
      localTabExpectedUrl: expectedUrls,
    });
  }

  #findMyGroupSharedTab(): LogicalTabSnapshot | undefined {
    const session = this.#session;
    if (session === null) return undefined;
    const g = this.#state.mediaGroups.find((grp) =>
      grp.members.some((m) => m.activeDeviceId === session.deviceId),
    );
    return g?.target ? this.#state.tabs.find((t) => t.id === g.target!.logicalTabId) : undefined;
  }

  #uniqueMemberCount(): number {
    return new Set(this.#state.peers.map((p) => p.userId)).size;
  }

  #findLocalTabForLogical(logicalTabId: string): number | null {
    for (const [localId, mapped] of this.#localTabToLogical) {
      if (mapped === logicalTabId) return localId;
    }
    return null;
  }

  #requireSession(): SlimSession {
    if (this.#session === null) throw new Error("请先登录");
    return this.#session;
  }

  #requireRoomId(): string {
    if (this.#state.activeRoomId === null) throw new Error("请先进入房间");
    return this.#state.activeRoomId;
  }

  async #withBusy<T>(fn: () => Promise<T>): Promise<T> {
    this.#busyCount += 1;
    if (this.#busyCount === 1) this.#patch({ busy: true });
    try {
      return await fn();
    } finally {
      this.#busyCount = Math.max(0, this.#busyCount - 1);
      if (this.#busyCount === 0) this.#patch({ busy: false });
    }
  }

  #patch(partial: Partial<SlimState>): void {
    this.#state = {
      ...this.#state,
      ...partial,
      stateRevision: this.#state.stateRevision + 1,
    };
    for (const listener of this.#listeners) {
      listener(this.#state);
    }
  }
}
