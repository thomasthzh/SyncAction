import {
  MediaObservedStateSchema,
  MediaTargetSchema,
  canonicalSharedPageIdentity,
  type DocumentRevision,
  type MediaObservedState,
  type MediaProvider,
  type MediaTarget,
} from "@syncaction/protocol";

const BILIBILI_PREVIEW_SELECTOR =
  ".video-page-card-small, .feed-card, .bili-video-card, .rcmd-box, .video-page-operator-card-small";
const BILIBILI_PLAYER_SELECTOR =
  "#bilibili-player, #bilibiliPlayer, #playerWrap, .bpx-player-container";
const MIN_PLAYING_AREA_RATIO = 0.35;
const MAX_MEDIA_DURATION_MS = 604_800_000;

export interface DetectedMedia {
  element: HTMLMediaElement;
  target: MediaTarget;
  observed: MediaObservedState;
}

function collectMediaElements(root: Document | ShadowRoot): HTMLMediaElement[] {
  const found: HTMLMediaElement[] = [...root.querySelectorAll<HTMLMediaElement>("video, audio")];
  for (const el of root.querySelectorAll("*")) {
    if (el.shadowRoot !== null) {
      found.push(...collectMediaElements(el.shadowRoot));
    }
  }
  return found;
}

export function detectMainMedia(
  doc: Document,
  win: Window,
  context: {
    logicalTabId: string;
    documentRevision: DocumentRevision;
    pageUrl: string;
  },
): DetectedMedia | null {
  let candidates = collectMediaElements(doc).filter((el) => isRendered(el, win));
  if (candidates.length === 0) return null;

  candidates = filterSiteCandidates(candidates, context.pageUrl);
  const element = pickPrincipalMedia(candidates);
  if (element === null) return null;

  const durationMs = readDurationMs(element);
  if (durationMs === null) return null;

  const { provider, mediaKey } = resolveMediaIdentity(context.pageUrl, element);
  const parsedTarget = MediaTargetSchema.safeParse({
    logicalTabId: context.logicalTabId,
    documentRevision: context.documentRevision,
    frameKey: "top",
    provider,
    mediaKey,
    durationMs,
  });
  if (!parsedTarget.success) return null;

  const observed = observeMediaElement(element, durationMs);
  if (observed === null) return null;

  return {
    element,
    target: parsedTarget.data,
    observed,
  };
}

export function observeMediaElement(
  media: HTMLMediaElement,
  durationMs: number,
): MediaObservedState | null {
  const rawPos = Number.isFinite(media.currentTime) ? Math.round(media.currentTime * 1_000) : 0;
  const positionMs = Math.max(0, Math.min(durationMs, rawPos));
  const rawRate = Number.isFinite(media.playbackRate) ? media.playbackRate : 1;
  const playbackRate = Math.max(0.25, Math.min(4, rawRate));
  const ended = Boolean(media.ended);
  const readyState = Number.isFinite(media.readyState) ? media.readyState : 0;

  const parsed = MediaObservedStateSchema.safeParse({
    observedAtClientMs: Date.now(),
    positionMs,
    paused: Boolean(media.paused),
    playbackRate,
    ended,
    buffering: !media.paused && !ended && readyState < 3,
  });
  return parsed.success ? parsed.data : null;
}

function isRendered(media: HTMLMediaElement, win: Window): boolean {
  if (!media.isConnected) return false;
  try {
    for (let el: Element | null = media; el !== null; el = el.parentElement) {
      const style = win.getComputedStyle(el);
      if (
        el.hasAttribute("hidden") ||
        style.display === "none" ||
        style.visibility === "hidden" ||
        Number.parseFloat(style.opacity || "1") <= 0
      ) {
        return false;
      }
    }
    const rect = media.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  } catch {
    return false;
  }
}

function filterSiteCandidates(elements: HTMLMediaElement[], pageUrl: string): HTMLMediaElement[] {
  let host: string;
  try {
    host = new URL(pageUrl).hostname;
  } catch {
    return elements;
  }
  if (host !== "bilibili.com" && !host.endsWith(".bilibili.com")) {
    return elements;
  }
  const withoutPreviews = elements.filter((el) => el.closest(BILIBILI_PREVIEW_SELECTOR) === null);
  const principals = withoutPreviews.filter((el) => el.closest(BILIBILI_PLAYER_SELECTOR) !== null);
  return principals.length > 0 ? principals : withoutPreviews;
}

function pickPrincipalMedia(elements: readonly HTMLMediaElement[]): HTMLMediaElement | null {
  if (elements.length === 0) return null;
  let maxArea = 0;
  for (const el of elements) {
    const area = mediaArea(el);
    if (area > maxArea) maxArea = area;
  }
  const minPlayingArea = maxArea * MIN_PLAYING_AREA_RATIO;
  let best: HTMLMediaElement | null = null;
  let bestPlaying = false;
  let bestArea = -1;
  for (const el of elements) {
    const area = mediaArea(el);
    const playing = !el.paused && !el.ended && area >= minPlayingArea;
    if (
      best === null ||
      (playing && !bestPlaying) ||
      (playing === bestPlaying && area > bestArea)
    ) {
      best = el;
      bestPlaying = playing;
      bestArea = area;
    }
  }
  return best;
}

function mediaArea(el: HTMLMediaElement): number {
  const rect = el.getBoundingClientRect();
  return Math.max(0, rect.width) * Math.max(0, rect.height);
}

function readDurationMs(media: HTMLMediaElement): number | null {
  const d = media.duration;
  if (!Number.isFinite(d) || d <= 0) return null;
  return Math.max(1, Math.min(MAX_MEDIA_DURATION_MS, Math.round(d * 1_000)));
}

export function resolveMediaIdentity(
  pageUrl: string,
  media: HTMLMediaElement,
): { provider: MediaProvider; mediaKey: string } {
  try {
    const url = new URL(pageUrl);
    if (url.hostname === "bilibili.com" || url.hostname.endsWith(".bilibili.com")) {
      const bangumi = /^\/bangumi\/play\/((?:ep|ss)[1-9][0-9]{0,19})\/?$/iu.exec(url.pathname);
      if (bangumi?.[1] !== undefined) {
        return { provider: "HTML5", mediaKey: `html5:bilibili-${bangumi[1].toLowerCase()}` };
      }
    }
    const canonical = canonicalSharedPageIdentity(pageUrl);
    if (canonical.startsWith("youtube:")) {
      return { provider: "YOUTUBE", mediaKey: canonical };
    }
    if (canonical.startsWith("bilibili:")) {
      return { provider: "BILIBILI", mediaKey: canonical };
    }
  } catch {
    // Fall back to deterministic HTML5 key below.
  }

  const rawSrc = (
    media.currentSrc ||
    media.getAttribute("src") ||
    media.querySelector?.("source[src]")?.getAttribute("src") ||
    ""
  ).trim();
  // Strip per-tab random blob: UUIDs so MSE/HLS players produce identical cross-device mediaKeys.
  const stableSrc = /^blob:/iu.test(rawSrc) ? "blob" : rawSrc;
  const poster = (media.getAttribute("poster") ?? "").trim();
  const docMedia = media.ownerDocument?.querySelectorAll?.("video, audio");
  const domIndex = docMedia ? Array.prototype.indexOf.call(docMedia, media) : -1;
  const seed = `${media.id}|${media.tagName}|${stableSrc}|${poster}|${media.parentElement?.id ?? ""}|${domIndex}`;
  return { provider: "HTML5", mediaKey: `html5:${hash32(seed)}` };
}

function hash32(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36).padStart(7, "0");
}
