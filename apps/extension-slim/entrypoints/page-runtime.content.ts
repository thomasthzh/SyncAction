import type { DocumentRevision, MediaObservedState } from "@syncaction/protocol";
import { defineContentScript } from "wxt/utils/define-content-script";
import { sameBoundDocumentUrl } from "../src/background/tabs.js";
import { BlobSourceGuard } from "../src/page/blob-guard.js";
import {
  planDriftCorrection,
  samePlaybackTarget,
  MEDIA_DURATION_TOLERANCE_MS,
  MEDIA_SAMPLE_TTL_MS,
  type DriftTrackerState,
} from "../src/page/drift.js";
import { FullscreenHud } from "../src/page/hud.js";
import { detectMainMedia, observeMediaElement, type DetectedMedia } from "../src/page/media.js";
import { matchesMediaAnnotation } from "../src/shared/media-anchor.js";
import type { BgToPageMessage, PageToBgMessage } from "../src/shared/types.js";

const GLOBAL_GUARD = "__SYNCACTION_SLIM_PAGE_RUNTIME_V2__";

export default defineContentScript({
  registration: "runtime",
  main() {
    if ((window as unknown as Record<string, unknown>)[GLOBAL_GUARD]) {
      return;
    }
    (window as unknown as Record<string, unknown>)[GLOBAL_GUARD] = true;

    let activeContext: {
      logicalTabId: string;
      documentRevision: DocumentRevision;
      isLeader: boolean;
      leaderName: string;
    } | null = null;
    let contextGeneration = 0;
    let currentMedia: DetectedMedia | null = null;
    let boundSource: string | null = null;
    let playbackActive = false;
    let activeGroupId: string | undefined;
    let lastTarget: DetectedMedia["target"] | null = null;
    // Only locally confirmed renditions of the current group/document can reuse
    // a generic HTML5 identity. A changed file URL alone is never evidence.
    const confirmedRenditions = new Map<string, { rawKey: string; key: string }>();
    function useConfirmedRendition(media: DetectedMedia | null): DetectedMedia | null {
      if (
        !media ||
        !activeGroupId ||
        !activeContext ||
        media.target.logicalTabId !== activeContext.logicalTabId ||
        !matchesRevision(media.target.documentRevision) ||
        blobGuard.wouldChangeDocument(window.location.href)
      )
        return media;
      const alias = confirmedRenditions.get(media.element.currentSrc);
      if (alias && alias.rawKey === media.target.mediaKey)
        return { ...media, target: { ...media.target, mediaKey: alias.key } };
      return media;
    }
    let pendingSource: {
      element: HTMLMediaElement;
      src: string;
      generation: number;
      mediaKey: string;
      durationMs: number;
    } | null = null;
    let boundKey: string | null = null;
    const blobGuard = new BlobSourceGuard(window.location.href);
    let heartbeatTimer: number | null = null;
    let spaTimer: number | null = null;
    let detachMediaListeners: (() => void) | null = null;
    let driftTracker: DriftTrackerState = { overEscalateSinceMs: null, lastAutoSeekAtMs: 0 };
    let lastKnownUrl = window.location.href;
    let pendingAutoplayTarget: {
      positionMs: number;
      leaderName: string;
      element: HTMLMediaElement;
      mediaKey: string;
      revSeq: number;
    } | null = null;
    /** Tokenized programmatic echo queue bound to (generation, element, event type). */
    interface ExpectedEcho {
      token: number;
      gen: number;
      el: HTMLMediaElement;
      type: string;
      deadline: number;
    }
    let echoSeq = 0;
    const programmaticExpected: ExpectedEcho[] = [];
    let hud: FullscreenHud | null = null;

    const isDetectedMediaAmbiguousOrSuperseded = (media: DetectedMedia | null): boolean => {
      if (media === null) return false;
      return blobGuard.isAmbiguousOrSuperseded(
        {
          currentSrc: media.element.currentSrc || "",
          provider: media.target.provider,
          mediaKey: media.target.mediaKey,
          durationMs: media.target.durationMs,
        },
        window.location.href,
      );
    };

    const isCurrentMediaAmbiguousSwap = (): boolean =>
      currentMedia !== null &&
      (currentMedia.element.currentSrc !== boundSource ||
        isDetectedMediaAmbiguousOrSuperseded(currentMedia));

    const sendToBg = (msg: PageToBgMessage) => {
      void chrome.runtime.sendMessage(msg).catch(() => undefined);
    };

    const markProgrammatic = (el: HTMLMediaElement, type: string, ttlMs: number): number => {
      const token = ++echoSeq;
      programmaticExpected.push({
        token,
        gen: contextGeneration,
        el,
        type,
        deadline: performance.now() + ttlMs,
      });
      return token;
    };

    const cancelProgrammatic = (token: number): void => {
      const idx = programmaticExpected.findIndex((e) => e.token === token);
      if (idx !== -1) programmaticExpected.splice(idx, 1);
    };

    const consumeProgrammatic = (el: HTMLMediaElement, type: string): boolean => {
      const now = performance.now();
      for (let i = programmaticExpected.length - 1; i >= 0; i -= 1) {
        if (
          programmaticExpected[i]!.deadline < now ||
          programmaticExpected[i]!.gen !== contextGeneration
        ) {
          programmaticExpected.splice(i, 1);
        }
      }
      const idx = programmaticExpected.findIndex(
        (e) => e.gen === contextGeneration && e.el === el && e.type === type && now <= e.deadline,
      );
      if (idx === -1) return false;
      programmaticExpected.splice(idx, 1);
      return true;
    };

    const getAnchorRect = () => {
      const el = !isCurrentMediaAmbiguousSwap() ? currentMedia?.element : undefined;
      if (el !== undefined && el.isConnected) {
        const r = el.getBoundingClientRect();
        if (r.width > 40 && r.height > 40) {
          return { left: r.left, top: r.top, width: r.width, height: r.height, isMediaRect: true };
        }
      }
      return {
        left: 0,
        top: 0,
        width: window.innerWidth,
        height: window.innerHeight,
        isMediaRect: false,
      };
    };

    function clearAutoplayOverlayAndNotify(notifyBg: boolean): void {
      const wasBlocked = pendingAutoplayTarget !== null;
      pendingAutoplayTarget = null;
      hud?.hideAutoplayUnlock();
      if (notifyBg && wasBlocked) {
        sendToBg({ type: "slim.media.autoplay-unlocked" });
      }
    }

    function ensureHud(): FullscreenHud {
      if (hud === null) {
        hud = new FullscreenHud({
          getAnchorRect,
          onUnlockAutoplay: async () => {
            const pending = pendingAutoplayTarget;
            if (blobGuard.wouldChangeDocument(window.location.href)) {
              clearAutoplayOverlayAndNotify(true);
              return false;
            }
            const bound = refreshMediaBinding();
            if (
              bound === null ||
              !bound.element.isConnected ||
              activeContext === null ||
              blobGuard.wouldChangeDocument(window.location.href) ||
              isCurrentMediaAmbiguousSwap() ||
              pendingAutoplayTarget !== pending
            ) {
              return false;
            }
            if (
              pending !== null &&
              (pending.element !== bound.element ||
                pending.mediaKey !== bound.target.mediaKey ||
                pending.revSeq !== activeContext.documentRevision.tabUpdatedAtSeq)
            ) {
              clearAutoplayOverlayAndNotify(true);
              return false;
            }
            const gen = contextGeneration;
            let playToken = 0;
            try {
              if (pending !== null) {
                const targetSec = pending.positionMs / 1_000;
                if (Math.abs(bound.element.currentTime - targetSec) > 0.15) {
                  markProgrammatic(bound.element, "seeked", 4_000);
                  bound.element.currentTime = targetSec;
                }
              }
              if (bound.element.paused) {
                playToken = markProgrammatic(bound.element, "play", 2_000);
              }
              await Promise.resolve(bound.element.play());
              if (
                gen !== contextGeneration ||
                activeContext === null ||
                pendingAutoplayTarget !== pending ||
                currentMedia?.element !== bound.element ||
                (pending !== null && currentMedia.target.mediaKey !== pending.mediaKey)
              ) {
                return false;
              }
              clearAutoplayOverlayAndNotify(true);
              return true;
            } catch {
              if (playToken !== 0) cancelProgrammatic(playToken);
              return false;
            }
          },
          onSendDanmaku: (text) => {
            if (activeContext === null || blobGuard.wouldChangeDocument(window.location.href)) {
              return;
            }
            sendToBg({
              type: "slim.danmaku.send",
              text,
              documentRevision: activeContext.documentRevision,
            });
          },
          onPenStroke: (stroke) => {
            if (activeContext === null || blobGuard.wouldChangeDocument(window.location.href)) {
              return;
            }
            const validMedia = !isCurrentMediaAmbiguousSwap() ? currentMedia : null;
            if (stroke.isMediaRect && validMedia === null) return;
            const media =
              stroke.isMediaRect && validMedia !== null
                ? {
                    provider: validMedia.target.provider,
                    mediaKey: validMedia.target.mediaKey,
                  }
                : undefined;
            sendToBg({
              type: "slim.pen.stroke",
              ...stroke,
              documentRevision: activeContext.documentRevision,
              ...(media ? { media } : {}),
            });
          },
          onPenClear: (previewId) => sendToBg({ type: "slim.pen.clear", previewId }),
          shouldRenderDanmaku: () =>
            activeContext !== null && !blobGuard.wouldChangeDocument(window.location.href),
        });
      }
      return hud;
    }

    function unbindMedia(notifyBg = false): void {
      const hadMedia = currentMedia !== null;
      detachMediaListeners?.();
      detachMediaListeners = null;
      currentMedia = null;
      boundSource = null;
      boundKey = null;
      if (hadMedia) contextGeneration++;
      programmaticExpected.length = 0;
      if (hadMedia) {
        clearAutoplayOverlayAndNotify(notifyBg);
        hud?.clearMediaAnnotations();
      }
      if (notifyBg && hadMedia && activeContext !== null) {
        sendToBg({ type: "slim.media.unbound" });
      }
    }

    function disposeAll(): void {
      contextGeneration += 1;
      clearSourceCheck();
      playbackActive = false;
      activeGroupId = undefined;
      lastTarget = null;
      confirmedRenditions.clear();
      if (
        currentMedia?.element.isConnected &&
        !isCurrentMediaAmbiguousSwap() &&
        !blobGuard.wouldChangeDocument(window.location.href)
      ) {
        currentMedia.element.playbackRate = 1;
      }
      unbindMedia();
      if (heartbeatTimer !== null) {
        window.clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (spaTimer !== null) {
        window.clearInterval(spaTimer);
        spaTimer = null;
      }
      activeContext = null;
      pendingAutoplayTarget = null;
      blobGuard.reset(window.location.href);
      lastKnownUrl = window.location.href;
      driftTracker = { overEscalateSinceMs: null, lastAutoSeekAtMs: 0 };
      hud?.dispose();
      hud = null;
    }

    function matchesRevision(rev: DocumentRevision | undefined): boolean {
      if (rev === undefined || activeContext === null) return true;
      return (
        rev.roomEpoch === activeContext.documentRevision.roomEpoch &&
        rev.tabUpdatedAtSeq === activeContext.documentRevision.tabUpdatedAtSeq
      );
    }

    // Explicit Alt+Click "指一下" 2s pulse cursor (ZERO continuous mouse spam, ZERO scroll sync)
    window.addEventListener(
      "click",
      (event: MouseEvent) => {
        if (
          activeContext === null ||
          !event.isTrusted ||
          !event.altKey ||
          blobGuard.wouldChangeDocument(window.location.href)
        ) {
          return;
        }
        const rect = getAnchorRect();
        if (rect.width <= 0 || rect.height <= 0) return;
        const x = (event.clientX - rect.left) / rect.width;
        const y = (event.clientY - rect.top) / rect.height;
        if (x < 0 || x > 1 || y < 0 || y > 1) return;
        const validMedia = !isCurrentMediaAmbiguousSwap() ? currentMedia : null;
        const media =
          rect.isMediaRect && validMedia !== null
            ? {
                provider: validMedia.target.provider,
                mediaKey: validMedia.target.mediaKey,
              }
            : undefined;
        sendToBg({
          type: "slim.pointer.ping",
          x,
          y,
          isMediaRect: rect.isMediaRect,
          documentRevision: activeContext.documentRevision,
          ...(media ? { media } : {}),
          viewportWidth: window.innerWidth,
          viewportHeight: window.innerHeight,
        });
      },
      { passive: true },
    );

    // Local Alt+T / Alt+P hotkeys when active in room (never touches Escape!)
    window.addEventListener("keydown", (event: KeyboardEvent) => {
      if (activeContext === null || !event.isTrusted || !event.altKey) return;
      const k = event.key.toLowerCase();
      if (k === "t") {
        event.preventDefault();
        ensureHud().toggleDanmakuInput();
      } else if (k === "p") {
        event.preventDefault();
        ensureHud().togglePen();
      }
    });

    function clearSourceCheck(): void {
      pendingSource = null;
      hud?.hideSourceCheck();
    }

    function requestSourceCheck(detected: DetectedMedia): void {
      if (!activeContext || !playbackActive) return;
      const src = detected.element.currentSrc;
      const { mediaKey, durationMs } = detected.target;
      if (
        pendingSource?.element === detected.element &&
        pendingSource.src === src &&
        pendingSource.generation === contextGeneration &&
        pendingSource.mediaKey === mediaKey &&
        pendingSource.durationMs === durationMs
      )
        return;
      clearSourceCheck();
      const ticket = {
        element: detected.element,
        src,
        generation: contextGeneration,
        mediaKey,
        durationMs,
      };
      const shown = ensureHud().showSourceCheck(() => {
        if (
          ticket !== pendingSource ||
          !activeContext ||
          !playbackActive ||
          contextGeneration !== ticket.generation ||
          blobGuard.wouldChangeDocument(window.location.href)
        )
          return;
        clearSourceCheck();
        const live = detectMainMedia(document, window, {
          ...activeContext,
          pageUrl: window.location.href,
        });
        if (
          !live ||
          live.element !== ticket.element ||
          live.element.currentSrc !== ticket.src ||
          live.target.mediaKey !== ticket.mediaKey ||
          live.target.durationMs !== ticket.durationMs ||
          !blobGuard.confirmReplacement(ticket.src, window.location.href)
        ) {
          refreshMediaBinding();
          return;
        }
        if (
          activeGroupId &&
          lastTarget?.provider === "HTML5" &&
          live.target.provider === "HTML5" &&
          live.target.mediaKey !== lastTarget.mediaKey &&
          Math.abs(lastTarget.durationMs - live.target.durationMs) <= MEDIA_DURATION_TOLERANCE_MS
        ) {
          confirmedRenditions.set(ticket.src, {
            rawKey: live.target.mediaKey,
            key: lastTarget.mediaKey,
          });
        }
        // Confirmation authorizes this local source, never a cached play/seek command.
        const bound = refreshMediaBinding();
        if (bound)
          sendToBg({
            type: "slim.media.state",
            target: bound.target,
            observed: bound.observed,
            userInitiated: false,
            trigger: "source-confirmed",
          });
      });
      if (shown) pendingSource = ticket;
    }

    function refreshMediaBinding(): DetectedMedia | null {
      if (activeContext === null || blobGuard.wouldChangeDocument(window.location.href)) {
        clearSourceCheck();
        unbindMedia(true);
        return null;
      }
      const detected = useConfirmedRendition(
        detectMainMedia(document, window, {
          logicalTabId: activeContext.logicalTabId,
          documentRevision: activeContext.documentRevision,
          pageUrl: window.location.href,
        }),
      );
      if (!detected || !detected.element.isConnected) {
        clearSourceCheck();
        unbindMedia(true);
        return null;
      }
      const decision = blobGuard.decision(detected.element.currentSrc, window.location.href);
      if (decision !== "ready") {
        unbindMedia(true);
        if (decision === "confirm") requestSourceCheck(detected);
        else clearSourceCheck();
        return null;
      }
      clearSourceCheck();
      lastTarget = detected.target;

      // Include local currentSrc in boundKey (not shared mediaKey) to detect local blob stream swaps
      const nextSrc = detected.element.currentSrc || "";
      const nextKey = `${activeContext.logicalTabId}:${activeContext.documentRevision.roomEpoch}:${activeContext.documentRevision.tabUpdatedAtSeq}:${detected.target.mediaKey}:${detected.target.durationMs}:${nextSrc}`;
      if (currentMedia?.element !== detected.element || boundKey !== nextKey) {
        unbindMedia(true);
        blobGuard.recordBound(
          {
            currentSrc: nextSrc,
            provider: detected.target.provider,
            mediaKey: detected.target.mediaKey,
            durationMs: detected.target.durationMs,
          },
          window.location.href,
        );
        boundKey = nextKey;
        boundSource = nextSrc;
        driftTracker = { overEscalateSinceMs: null, lastAutoSeekAtMs: Number.NEGATIVE_INFINITY };
        currentMedia = detected;

        const onMediaEvent = (event: Event) => {
          const live = currentMedia;
          if (live === null || !live.element.isConnected || activeContext === null) return;
          if (
            live.element.currentSrc !== nextSrc ||
            blobGuard.wouldChangeDocument(window.location.href)
          ) {
            refreshMediaBinding();
            return;
          }
          if (event.type === "playing") {
            if (pendingAutoplayTarget !== null) clearAutoplayOverlayAndNotify(true);
            return;
          }
          if (consumeProgrammatic(live.element, event.type)) {
            return; // Programmatic sync echo — suppress without swallowing real user actions
          }
          if (blobGuard.wouldChangeDocument(window.location.href)) return;
          if (isCurrentMediaAmbiguousSwap()) return;
          if (event.type === "play" && pendingAutoplayTarget !== null) {
            clearAutoplayOverlayAndNotify(true);
          }
          const observed = observeMediaElement(live.element, live.target.durationMs);
          if (observed === null) return;
          const trigger = event.type as "pause" | "play" | "seeked" | "ratechange";
          const isNaturalEnd = trigger === "pause" && live.element.ended;
          sendToBg({
            type: "slim.media.state",
            target: live.target,
            observed,
            userInitiated:
              !isNaturalEnd &&
              (trigger === "pause" ||
                trigger === "play" ||
                trigger === "seeked" ||
                trigger === "ratechange"),
            trigger,
          });
        };
        const onMetadataChange = () => {
          refreshMediaBinding();
        };

        const events = ["play", "playing", "pause", "seeked", "ratechange"] as const;
        for (const ev of events) detected.element.addEventListener(ev, onMediaEvent);
        detected.element.addEventListener("loadedmetadata", onMetadataChange);
        detected.element.addEventListener("durationchange", onMetadataChange);
        detachMediaListeners = () => {
          for (const ev of events) detected.element.removeEventListener(ev, onMediaEvent);
          detected.element.removeEventListener("loadedmetadata", onMetadataChange);
          detected.element.removeEventListener("durationchange", onMetadataChange);
        };
      } else {
        currentMedia = detected;
      }
      return currentMedia;
    }

    // A resource can be replaced before the site updates its URL or duration.
    // Capturing here also covers the gap after the old element listeners detach.
    const invalidateResource = (ev: Event) => {
      if (!activeContext) return;
      if (pendingSource?.element === ev.target) clearSourceCheck();
      if (currentMedia?.element === ev.target) unbindMedia(true);
    };
    document.addEventListener("emptied", invalidateResource, true);
    document.addEventListener("loadstart", invalidateResource, true);
    document.addEventListener(
      "loadedmetadata",
      () => {
        if (activeContext && !currentMedia) refreshMediaBinding();
      },
      true,
    );

    function startLoops(): void {
      if (heartbeatTimer !== null) window.clearInterval(heartbeatTimer);
      heartbeatTimer = window.setInterval(() => {
        if (activeContext === null || blobGuard.wouldChangeDocument(window.location.href)) return;
        const bound = refreshMediaBinding();
        if (bound === null || isCurrentMediaAmbiguousSwap()) return;
        const observed = observeMediaElement(bound.element, bound.target.durationMs);
        if (observed === null) return;
        sendToBg({
          type: "slim.media.state",
          target: bound.target,
          observed,
          userInitiated: false,
          trigger: "heartbeat",
        });
      }, 2_000);

      if (spaTimer !== null) window.clearInterval(spaTimer);
      spaTimer = window.setInterval(() => {
        if (activeContext === null) return;
        if (window.location.href !== lastKnownUrl) {
          lastKnownUrl = window.location.href;
          if (blobGuard.wouldChangeDocument(lastKnownUrl)) {
            clearSourceCheck();
            unbindMedia(true);
            clearAutoplayOverlayAndNotify(true);
            hud?.clearDanmaku();
            hud?.clearAllAnnotations();
          }
          sendToBg({ type: "slim.page.spa-url", url: lastKnownUrl, title: document.title });
        }
      }, 500);
    }

    function applyLeaderSync(
      bound: DetectedMedia,
      leader: MediaObservedState,
      ageMs: number,
      leaderName: string,
      isGrace: boolean,
    ): void {
      // If leader paused or ended, immediately dismiss any pending autoplay unlock dialog
      // even when the local element is already paused (so plan.pause won't be emitted).
      if (leader.paused || leader.ended) {
        clearAutoplayOverlayAndNotify(true);
      }
      if (isCurrentMediaAmbiguousSwap()) return;
      const local = observeMediaElement(bound.element, bound.target.durationMs);
      if (local === null) return;
      const plan = planDriftCorrection({
        leader,
        local,
        durationMs: bound.target.durationMs,
        elapsedSinceUpdateMs: ageMs,
        isGrace,
        nowMs: performance.now(),
        tracker: driftTracker,
      });
      driftTracker = plan.nextTracker;

      const el = bound.element;
      const gen = contextGeneration;
      if (plan.seekToMs !== undefined) {
        const targetSec = plan.seekToMs / 1_000;
        if (Math.abs(el.currentTime - targetSec) > 0.15) {
          markProgrammatic(el, "seeked", 4_000);
          el.currentTime = targetSec;
        }
      }
      if (
        plan.playbackRate !== undefined &&
        Math.abs(el.playbackRate - plan.playbackRate) > 0.005
      ) {
        markProgrammatic(el, "ratechange", 2_000);
        el.playbackRate = plan.playbackRate;
      }
      if (plan.pause) {
        clearAutoplayOverlayAndNotify(true);
        if (!el.paused) {
          markProgrammatic(el, "pause", 2_000);
          el.pause();
        }
      } else if (plan.play) {
        // While autoplay unlock dialog is open, keep pending position current without spamming play() retries
        if (pendingAutoplayTarget !== null) {
          const targetPos = plan.seekToMs ?? leader.positionMs;
          pendingAutoplayTarget = {
            ...pendingAutoplayTarget,
            positionMs: targetPos,
            leaderName,
          };
          ensureHud().showAutoplayUnlock(leaderName, targetPos);
          return;
        }
        const playToken = el.paused ? markProgrammatic(el, "play", 2_000) : 0;
        void Promise.resolve(el.play()).catch((err: unknown) => {
          if (playToken !== 0) cancelProgrammatic(playToken);
          if (
            gen !== contextGeneration ||
            activeContext === null ||
            currentMedia?.element !== el ||
            isCurrentMediaAmbiguousSwap() ||
            blobGuard.wouldChangeDocument(window.location.href)
          ) {
            return; // Context was disposed or rebound while play() was pending
          }
          const name = (err as { name?: string } | null)?.name;
          if (name === "NotAllowedError") {
            const targetPos = plan.seekToMs ?? leader.positionMs;
            pendingAutoplayTarget = {
              positionMs: targetPos,
              leaderName,
              element: el,
              mediaKey: bound.target.mediaKey,
              revSeq: activeContext.documentRevision.tabUpdatedAtSeq,
            };
            ensureHud().showAutoplayUnlock(leaderName, targetPos);
            sendToBg({ type: "slim.media.autoplay-blocked", positionMs: targetPos });
          }
        });
      }
    }

    chrome.runtime.onMessage.addListener((message: BgToPageMessage, _sender, sendResponse) => {
      switch (message.type) {
        case "slim.media.probe": {
          if (
            message.expectedUrl !== undefined &&
            !sameBoundDocumentUrl(window.location.href, message.expectedUrl)
          ) {
            sendResponse({ target: null, observed: null });
            return false;
          }
          const detected = useConfirmedRendition(
            detectMainMedia(document, window, {
              logicalTabId: message.logicalTabId,
              documentRevision: message.documentRevision,
              pageUrl: window.location.href,
            }),
          );
          if (detected === null || isDetectedMediaAmbiguousOrSuperseded(detected)) {
            if (
              activeContext &&
              matchesRevision(message.documentRevision) &&
              activeContext.logicalTabId === message.logicalTabId
            ) {
              playbackActive = true;
              refreshMediaBinding();
            }
            sendResponse({ target: null, observed: null });
          } else {
            blobGuard.recordProbeAccepted(detected.element.currentSrc || "", window.location.href);
            sendResponse({ target: detected.target, observed: detected.observed });
          }
          return false;
        }
        case "slim.page.init": {
          if (
            message.expectedUrl !== undefined &&
            !sameBoundDocumentUrl(window.location.href, message.expectedUrl)
          ) {
            sendResponse({ ok: false });
            return false;
          }
          const docUrlChanged = blobGuard.wouldChangeDocument(window.location.href);
          const navOrTabChanged =
            activeContext?.logicalTabId !== message.logicalTabId ||
            activeContext?.documentRevision.roomEpoch !== message.documentRevision.roomEpoch ||
            docUrlChanged;
          const changed =
            navOrTabChanged ||
            activeGroupId !== message.playbackGroupId ||
            activeContext?.documentRevision.tabUpdatedAtSeq !==
              message.documentRevision.tabUpdatedAtSeq;
          const roleChanged = activeContext !== null && activeContext.isLeader !== message.isLeader;
          if (changed || roleChanged) {
            contextGeneration += 1;
            clearAutoplayOverlayAndNotify(true);
          }
          activeContext = {
            logicalTabId: message.logicalTabId,
            documentRevision: message.documentRevision,
            isLeader: message.isLeader,
            leaderName: message.leaderName,
          };
          lastKnownUrl = window.location.href;
          activeGroupId = message.playbackGroupId;
          playbackActive = message.isLeader || !!activeGroupId;
          if (changed || roleChanged || !playbackActive) clearSourceCheck();
          blobGuard.onPageInit(window.location.href);
          if (changed) {
            lastTarget = null;
            confirmedRenditions.clear();
            hud?.clearDanmaku();
            hud?.clearAllAnnotations();
            driftTracker = { overEscalateSinceMs: null, lastAutoSeekAtMs: 0 };
            unbindMedia();
          }
          refreshMediaBinding();
          startLoops();
          ensureHud().showStatusCapsule(
            message.isLeader
              ? `● ${message.memberCount} 人 · 你在领播`
              : activeGroupId
                ? `● ${message.memberCount} 人 · 跟随 ${message.leaderName}`
                : `● ${message.memberCount} 人 · 共享页面`,
          );
          sendResponse({ ok: true });
          return false;
        }
        case "slim.page.dispose":
          disposeAll();
          sendResponse({ ok: true });
          return false;
        case "slim.media.sync": {
          if (
            activeContext === null ||
            activeContext.isLeader ||
            message.groupId !== activeGroupId ||
            message.ageMs >= MEDIA_SAMPLE_TTL_MS ||
            blobGuard.wouldChangeDocument(window.location.href)
          ) {
            sendResponse({ ok: false });
            return false;
          }
          if (
            activeContext.logicalTabId !== message.target.logicalTabId ||
            !matchesRevision(message.target.documentRevision)
          ) {
            sendResponse({ ok: false });
            return false;
          }
          playbackActive = true;
          const bound = refreshMediaBinding();
          if (bound !== null && samePlaybackTarget(bound.target, message.target)) {
            applyLeaderSync(
              bound,
              message.leaderObserved,
              message.ageMs,
              message.leaderName,
              message.isGrace,
            );
            sendResponse({ ok: true });
          } else {
            sendResponse({ ok: false });
          }
          return false;
        }
        case "slim.media.prepare-unlock": {
          // If native <video>/replaced element is fullscreen, exit fullscreen so the HUD unlock dialog is visible.
          const fs = document.fullscreenElement;
          if (
            fs !== null &&
            ["VIDEO", "CANVAS", "IFRAME", "IMG", "OBJECT", "EMBED"].includes(fs.tagName)
          ) {
            void document.exitFullscreen?.().catch(() => undefined);
          }
          if (pendingAutoplayTarget !== null) {
            ensureHud().showAutoplayUnlock(
              pendingAutoplayTarget.leaderName,
              pendingAutoplayTarget.positionMs,
            );
          }
          sendResponse({ ok: true });
          return false;
        }
        case "slim.hud.episode-prompt":
          clearSourceCheck();
          ensureHud().showEpisodePrompt(message.leaderName, () => {
            sendToBg({ type: "slim.page.follow-episode", logicalTabId: message.logicalTabId });
          });
          sendResponse({ ok: true });
          return false;
        case "slim.danmaku.show":
          if (
            activeContext !== null &&
            !blobGuard.wouldChangeDocument(window.location.href) &&
            matchesRevision(message.documentRevision)
          ) {
            ensureHud().showDanmakuOrReaction(message.text, message.senderName);
          }
          sendResponse({ ok: true });
          return false;
        case "slim.danmaku.toggle-input":
          if (activeContext !== null) ensureHud().toggleDanmakuInput();
          sendResponse({ ok: true });
          return false;
        case "slim.pointer.remote":
          if (
            activeContext !== null &&
            !blobGuard.wouldChangeDocument(window.location.href) &&
            matchesRevision(message.documentRevision) &&
            matchesMediaAnnotation(
              message.isMediaRect,
              message.mediaKey,
              !isCurrentMediaAmbiguousSwap() ? currentMedia?.target.mediaKey : undefined,
            )
          ) {
            ensureHud().showRemoteCursor(
              message.key,
              message.displayName,
              message.color,
              message.x,
              message.y,
              message.isMediaRect,
            );
          }
          sendResponse({ ok: true });
          return false;
        case "slim.pointer.clear":
          hud?.clearRemoteCursor(message.key);
          sendResponse({ ok: true });
          return false;
        case "slim.pen.toggle":
          if (activeContext !== null) void ensureHud().togglePen();
          sendResponse({ ok: true });
          return false;
        case "slim.pen.remote":
          if (
            activeContext !== null &&
            !blobGuard.wouldChangeDocument(window.location.href) &&
            matchesRevision(message.documentRevision) &&
            matchesMediaAnnotation(
              message.isMediaRect,
              message.mediaKey,
              !isCurrentMediaAmbiguousSwap() ? currentMedia?.target.mediaKey : undefined,
            )
          ) {
            ensureHud().addRemoteStroke(
              message.previewId,
              message.points,
              message.rgb,
              message.width,
              message.isMediaRect,
            );
          }
          sendResponse({ ok: true });
          return false;
        case "slim.pen.remote-clear":
          hud?.removeRemoteStroke(message.previewId);
          sendResponse({ ok: true });
          return false;
      }
    });
  },
});
