/**
 * Shadow DOM Fullscreen-Safe In-Page HUD (Round 3 hardened):
 * - Single HUD notice arbiter (AUTOPLAY_UNLOCK > EPISODE_PROMPT > STATUS_CAPSULE).
 * - Light & dark prefers-color-scheme + WCAG contrast text on cursor labels + accessible unlock dialog focus.
 * - Reduced-motion static danmaku lane spacing (3,600ms > 3,500ms display) + full timer cleanup on dispose().
 * - Strict isMediaRect coordinate contract for both pointers and pen strokes (never mis-maps viewport <-> media).
 * - Non-secure HTTP context safe UUID generator (crypto.getRandomValues fallback).
 * - Narrow-viewport (320px @ 200% zoom) responsive pen bar & danmaku composer.
 */

const REACTION_EMOJIS = new Set(["😂", "😭", "🔥", "❤️", "👀"]);
const SAFE_HEX_COLOR = /^#[0-9a-f]{6}$/iu;
const REPLACED_FS_TAGS = new Set(["VIDEO", "CANVAS", "IFRAME", "IMG", "OBJECT", "EMBED"]);
const PEN_LIFETIME_MS = 4_500;
const PULSE_LIFETIME_MS = 2_000;
const PEN_COLORS: ReadonlyArray<{
  label: string;
  rgb: { r: number; g: number; b: number };
  css: string;
}> = [
  { label: "红色", rgb: { r: 239, g: 68, b: 68 }, css: "#ef4444" },
  { label: "黄色", rgb: { r: 250, g: 204, b: 21 }, css: "#facc15" },
  { label: "绿色", rgb: { r: 34, g: 197, b: 94 }, css: "#22c55e" },
  { label: "蓝色", rgb: { r: 59, g: 130, b: 246 }, css: "#3b82f6" },
];

export interface AnchorRect {
  left: number;
  top: number;
  width: number;
  height: number;
  isMediaRect: boolean;
}

export interface HudCallbacks {
  getAnchorRect(): AnchorRect;
  onUnlockAutoplay(): Promise<boolean>;
  onSendDanmaku(text: string): void;
  onPenStroke(input: {
    previewId: string;
    points: Array<{ x: number; y: number; pressure: number }>;
    rgb: { r: number; g: number; b: number };
    width: number;
    isMediaRect: boolean;
    layoutWidth: number;
    layoutHeight: number;
  }): void;
  onPenClear(previewId: string): void;
  shouldRenderDanmaku?(): boolean;
}

export function isQuickReaction(text: string): boolean {
  return REACTION_EMOJIS.has(text.trim());
}

export function sanitizeHexColor(color: string, fallback = "#176657"): string {
  return SAFE_HEX_COLOR.test(color) ? color : fallback;
}

/** Picks whichever foreground (#11201b or #ffffff) achieves higher WCAG contrast ratio. */
export function pickContrastText(hex: string): string {
  const safe = sanitizeHexColor(hex);
  const r = parseInt(safe.slice(1, 3), 16) / 255;
  const g = parseInt(safe.slice(3, 5), 16) / 255;
  const b = parseInt(safe.slice(5, 7), 16) / 255;
  const toLin = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  const lum = 0.2126 * toLin(r) + 0.7152 * toLin(g) + 0.0722 * toLin(b);
  const whiteContrast = 1.05 / (lum + 0.05);
  const darkContrast = (lum + 0.05) / (0.0123 + 0.05);
  return darkContrast >= whiteContrast ? "#11201b" : "#ffffff";
}

/** Secure-context-independent RFC4122 v4 UUID generator (works on plain http:// video pages). */
export function safeRandomUuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Uniformly downsamples stroke points to <= maxPoints while preserving start and end points. */
export function downsamplePoints<T>(points: readonly T[], maxPoints = 512): T[] {
  if (points.length <= maxPoints) return [...points];
  const out: T[] = [];
  const step = (points.length - 1) / (maxPoints - 1);
  for (let i = 0; i < maxPoints; i += 1) {
    out.push(points[Math.round(i * step)]!);
  }
  return out;
}

export class ReactionCoalescer {
  #buckets = new Map<string, { count: number; lastAtMs: number }>();

  public push(emoji: string, nowMs: number = Date.now(), windowMs = 800): number {
    const key = emoji.trim();
    const existing = this.#buckets.get(key);
    if (existing !== undefined && nowMs - existing.lastAtMs <= windowMs) {
      existing.count += 1;
      existing.lastAtMs = nowMs;
      return existing.count;
    }
    this.#buckets.set(key, { count: 1, lastAtMs: nowMs });
    return 1;
  }
}

export class FullscreenHud {
  readonly #cb: HudCallbacks;
  readonly #host: HTMLDivElement;
  readonly #shadow: ShadowRoot;
  readonly #capsule: HTMLDivElement;
  readonly #danmakuLayer: HTMLDivElement;
  readonly #cursorLayer: HTMLDivElement;
  readonly #unlockOverlay: HTMLDivElement;
  readonly #episodeToast: HTMLDivElement;
  readonly #canvas: HTMLCanvasElement;
  readonly #coalescer = new ReactionCoalescer();
  #activeReactionBadges = new Map<string, { el: HTMLDivElement; timer: number }>();
  #trackBusyUntil: [number, number] = [0, 0];
  #timers = new Set<number>();
  #danmakuTimers = new Set<number>();
  #capsuleTimer: number | null = null;
  #episodeTimer: number | null = null;
  #activeNoticeKind: "NONE" | "CAPSULE" | "EPISODE" | "UNLOCK" | "SOURCE" = "NONE";
  #previousFocus: HTMLElement | null = null;
  #disposed = false;
  #remoteCursors = new Map<string, { el: HTMLDivElement; timer: number; isMediaRect: boolean }>();
  #penEnabled = false;
  #penColorIdx = 0;
  #penBar: HTMLDivElement | null = null;
  #danmakuForm: HTMLFormElement | null = null;
  #localStrokeIds = new Set<string>();
  #strokes = new Map<
    string,
    {
      points: Array<{ x: number; y: number; pressure: number }>;
      rgb: { r: number; g: number; b: number };
      width: number;
      isMediaRect: boolean;
      createdAt: number;
      expiresAt: number;
    }
  >();
  #activeStrokeId: string | null = null;
  #activeStrokeIsMediaRect = false;
  #activePoints: Array<{ x: number; y: number; pressure: number }> = [];
  #lastStrokeEmitAt = 0;
  #redrawInterval: number;
  #onFullscreenChange: () => void;

  public constructor(cb: HudCallbacks) {
    this.#cb = cb;
    this.#host = document.createElement("div");
    this.#host.id = "syncaction-slim-hud-host";
    Object.assign(this.#host.style, {
      position: "fixed",
      inset: "0",
      zIndex: "2147483646",
      pointerEvents: "none",
    });

    this.#shadow = this.#host.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = `
      :host { all: initial; font-family: system-ui, -apple-system, "PingFang SC", sans-serif;
        --hud-bg: rgba(247, 248, 246, 0.94); --hud-fg: #172322; --hud-btn: #176657; --hud-btn-fg: #fff;
        --hud-border: rgba(23, 35, 34, 0.35); }
      @media (prefers-color-scheme: dark) {
        :host { --hud-bg: rgba(20, 25, 24, 0.92); --hud-fg: #E7ECE9; --hud-btn: #8BD8BF; --hud-btn-fg: #11201B;
          --hud-border: rgba(231, 236, 233, 0.38); }
      }
      * { box-sizing: border-box; }
      .capsule { position: fixed; top: 14px; right: 16px; max-width: calc(100vw - 24px); padding: 6px 12px;
        border-radius: 999px; background: var(--hud-bg); color: var(--hud-fg); font-size: 12px; font-weight: 600;
        border: 1px solid var(--hud-border); backdrop-filter: blur(8px); opacity: 0; transition: opacity 180ms ease; }
      .capsule.show { opacity: 1; }
      .unlock { position: fixed; top: 50%; left: 50%; transform: translate(-50%, -50%); max-width: calc(100vw - 24px);
        display: none; flex-direction: column; align-items: center; gap: 10px; padding: 16px 22px;
        border-radius: 14px; background: var(--hud-bg); color: var(--hud-fg); border: 1px solid var(--hud-border);
        backdrop-filter: blur(10px); pointer-events: auto; box-shadow: 0 12px 32px rgba(0,0,0,0.35); }
      .unlock.show { display: flex; }
      .btn { cursor: pointer; border: none; border-radius: 8px; padding: 8px 16px; min-height: 36px;
        background: var(--hud-btn); color: var(--hud-btn-fg); font-size: 13px; font-weight: 600; }
      .btn-ghost { cursor: pointer; border: 1px solid var(--hud-border); border-radius: 8px; min-height: 32px;
        padding: 4px 10px; background: transparent; color: var(--hud-fg); font-size: 12px; }
      .toast { position: fixed; top: 14px; right: 16px; max-width: calc(100vw - 24px); display: none;
        flex-wrap: wrap; align-items: center; gap: 8px; padding: 8px 14px; border-radius: 10px;
        background: var(--hud-bg); color: var(--hud-fg); border: 1px solid var(--hud-border);
        font-size: 13px; backdrop-filter: blur(8px); pointer-events: auto; }
      .toast.show { display: flex; }
      .danmaku { position: fixed; left: 100vw; white-space: nowrap; font-size: 19px; font-weight: 600;
        color: #fff; text-shadow: 0 1px 4px rgba(0,0,0,0.85); pointer-events: none;
        transition: transform 7s linear; will-change: transform; }
      .danmaku.static { left: 16px; max-width: calc(100vw - 32px); overflow: hidden; text-overflow: ellipsis;
        transition: none; background: rgba(0,0,0,0.65); padding: 2px 8px; border-radius: 6px; }
      .reaction { position: fixed; right: 20px; bottom: 88px; font-size: 26px; font-weight: 700;
        color: #fff; text-shadow: 0 2px 8px rgba(0,0,0,0.75); pointer-events: none; }
      .cursor-pulse { position: fixed; left: 0; top: 0; display: flex; align-items: center; gap: 5px;
        pointer-events: none; animation: fadePulse 2s ease-out forwards; }
      .cursor-ring { width: 14px; height: 14px; border-radius: 50%; border: 2px solid #fff;
        box-shadow: 0 0 0 2px rgba(0,0,0,0.45); }
      @keyframes fadePulse { 0% { opacity: 1; } 75% { opacity: 1; } 100% { opacity: 0; } }
      @media (prefers-reduced-motion: reduce) {
        .cursor-pulse { animation: none; }
        .capsule { transition: none; }
      }
    `;
    this.#shadow.append(style);

    this.#canvas = document.createElement("canvas");
    Object.assign(this.#canvas.style, {
      position: "fixed",
      inset: "0",
      width: "100vw",
      height: "100vh",
      pointerEvents: "none",
      touchAction: "none",
    });
    this.#bindCanvasDrawing();

    this.#danmakuLayer = document.createElement("div");
    this.#cursorLayer = document.createElement("div");

    this.#capsule = document.createElement("div");
    this.#capsule.className = "capsule";
    this.#capsule.setAttribute("role", "status");

    this.#unlockOverlay = document.createElement("div");
    this.#unlockOverlay.className = "unlock";
    this.#unlockOverlay.setAttribute("role", "dialog");
    this.#unlockOverlay.setAttribute("aria-label", "需要点击解锁视频自动播放");

    this.#episodeToast = document.createElement("div");
    this.#episodeToast.className = "toast";
    this.#episodeToast.setAttribute("role", "status");

    this.#shadow.append(
      this.#canvas,
      this.#danmakuLayer,
      this.#cursorLayer,
      this.#capsule,
      this.#unlockOverlay,
      this.#episodeToast,
    );

    this.#mount();
    this.#onFullscreenChange = () => this.#mount();
    document.addEventListener("fullscreenchange", this.#onFullscreenChange);
    this.#redrawInterval = window.setInterval(() => {
      if (this.#strokes.size > 0) this.#redrawStrokes();
    }, 60);
  }

  #schedule(fn: () => void, ms: number): number {
    const id = window.setTimeout(() => {
      this.#timers.delete(id);
      if (!this.#disposed) fn();
    }, ms);
    this.#timers.add(id);
    return id;
  }

  #scheduleDanmaku(fn: () => void, ms: number): number {
    const id = window.setTimeout(() => {
      this.#danmakuTimers.delete(id);
      this.#timers.delete(id);
      if (!this.#disposed) fn();
    }, ms);
    this.#timers.add(id);
    this.#danmakuTimers.add(id);
    return id;
  }

  public clearDanmaku(): void {
    for (const id of this.#danmakuTimers) {
      window.clearTimeout(id);
      this.#timers.delete(id);
    }
    this.#danmakuTimers.clear();
    this.#activeReactionBadges.clear();
    this.#trackBusyUntil = [0, 0];
    this.#danmakuLayer.textContent = "";
  }

  #mount(): void {
    const fs = document.fullscreenElement;
    // Replaced elements (<video>, <canvas>, <iframe>, etc.) cannot render appended HUD children.
    const container = fs !== null && !REPLACED_FS_TAGS.has(fs.tagName) ? fs : document.body;
    if (container !== null && this.#host.parentElement !== container) {
      container.append(this.#host);
    }
  }

  #resolveSpaceRect(isMediaRect: boolean): AnchorRect | null {
    if (!isMediaRect) {
      return {
        left: 0,
        top: 0,
        width: window.innerWidth,
        height: window.innerHeight,
        isMediaRect: false,
      };
    }
    const anchor = this.#cb.getAnchorRect();
    if (!anchor.isMediaRect || anchor.width <= 0 || anchor.height <= 0) {
      return null; // Media-anchored mark suppressed when receiver has no matching video rect
    }
    return anchor;
  }

  #clearLowerNotices(): void {
    this.#capsule.classList.remove("show");
    this.#episodeToast.classList.remove("show");
    if (this.#capsuleTimer !== null) window.clearTimeout(this.#capsuleTimer);
    if (this.#episodeTimer !== null) window.clearTimeout(this.#episodeTimer);
  }

  public showStatusCapsule(text: string, autoFadeMs = 2_500): void {
    if (this.#disposed) return;
    if (this.#activeNoticeKind !== "NONE" && this.#activeNoticeKind !== "CAPSULE") return;
    this.#activeNoticeKind = "CAPSULE";
    this.#capsule.textContent = text;
    this.#capsule.classList.add("show");
    if (this.#capsuleTimer !== null) window.clearTimeout(this.#capsuleTimer);
    if (autoFadeMs > 0) {
      this.#capsuleTimer = this.#schedule(() => {
        this.#capsule.classList.remove("show");
        if (this.#activeNoticeKind === "CAPSULE") this.#activeNoticeKind = "NONE";
      }, autoFadeMs);
    }
  }

  public showAutoplayUnlock(leaderName: string, positionMs: number): void {
    if (this.#disposed) return;
    const alreadyOpen = this.#activeNoticeKind === "UNLOCK";
    this.#clearLowerNotices();
    this.#activeNoticeKind = "UNLOCK";
    const sec = Math.max(0, Math.floor(positionMs / 1_000));
    const timeStr = `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
    const nextText = `已经到 ${timeStr}，点一下和${leaderName}一起播`;

    // If already open, update text in-place without rebuilding the button or stealing active click/focus
    if (alreadyOpen) {
      const existingLabel =
        this.#unlockOverlay.querySelector<HTMLDivElement>("[data-unlock-label]");
      if (existingLabel !== null) {
        existingLabel.textContent = nextText;
        return;
      }
    }

    this.#previousFocus =
      document.activeElement instanceof HTMLElement && document.activeElement !== this.#host
        ? document.activeElement
        : null;
    this.#unlockOverlay.replaceChildren();
    const label = document.createElement("div");
    label.setAttribute("data-unlock-label", "1");
    label.textContent = nextText;
    const btn = document.createElement("button");
    btn.className = "btn";
    btn.type = "button";
    btn.textContent = "一起播";
    btn.onclick = () => {
      btn.disabled = true;
      void this.#cb.onUnlockAutoplay().then((ok) => {
        if (this.#disposed) return;
        btn.disabled = false;
        if (ok) {
          this.hideAutoplayUnlock();
        } else {
          btn.textContent = "再试一次";
        }
      });
    };
    this.#unlockOverlay.append(label, btn);
    this.#unlockOverlay.classList.add("show");
    btn.focus();
  }

  public hideAutoplayUnlock(): void {
    const wasOpen = this.#unlockOverlay.classList.contains("show");
    this.#unlockOverlay.classList.remove("show");
    if (this.#activeNoticeKind === "UNLOCK") this.#activeNoticeKind = "NONE";
    if (wasOpen && this.#previousFocus?.isConnected) {
      this.#previousFocus.focus();
    }
    this.#previousFocus = null;
  }

  public hideSourceCheck(): void {
    if (this.#activeNoticeKind !== "SOURCE") return;
    this.#episodeToast.classList.remove("show");
    this.#episodeToast.replaceChildren();
    this.#activeNoticeKind = "NONE";
  }

  public showSourceCheck(onConfirm: () => void): boolean {
    if (
      this.#disposed ||
      this.#activeNoticeKind === "UNLOCK" ||
      this.#activeNoticeKind === "EPISODE"
    )
      return false;
    this.#clearLowerNotices();
    const label = document.createElement("span");
    label.textContent = "视频源已变化，同步已暂停";
    const button = document.createElement("button");
    button.className = "btn";
    button.type = "button";
    button.textContent = "还是同一集，继续同步";
    button.onclick = (event) => {
      if (!event.isTrusted || this.#disposed || this.#activeNoticeKind !== "SOURCE") return;
      onConfirm();
    };
    this.#episodeToast.replaceChildren();
    this.#episodeToast.append(label, button);
    this.#episodeToast.classList.add("show");
    this.#activeNoticeKind = "SOURCE";
    return true;
  }

  public showEpisodePrompt(leaderName: string, onFollow: () => void): void {
    if (this.#disposed || this.#activeNoticeKind === "UNLOCK") return;
    this.#clearLowerNotices();
    this.#activeNoticeKind = "EPISODE";
    this.#episodeToast.replaceChildren();
    const msg = document.createElement("span");
    msg.textContent = `${leaderName} 切到了新的一集`;
    const go = document.createElement("button");
    go.className = "btn";
    go.type = "button";
    go.style.padding = "4px 10px";
    go.style.minHeight = "30px";
    go.style.fontSize = "12px";
    go.textContent = "一起切";
    go.onclick = () => {
      this.#episodeToast.classList.remove("show");
      this.#activeNoticeKind = "NONE";
      onFollow();
    };
    const stay = document.createElement("button");
    stay.className = "btn-ghost";
    stay.type = "button";
    stay.textContent = "留在这里";
    stay.onclick = () => {
      this.#episodeToast.classList.remove("show");
      this.#activeNoticeKind = "NONE";
    };
    this.#episodeToast.append(msg, go, stay);
    this.#episodeToast.classList.add("show");
    this.#episodeTimer = this.#schedule(() => {
      this.#episodeToast.classList.remove("show");
      if (this.#activeNoticeKind === "EPISODE") this.#activeNoticeKind = "NONE";
    }, 6_000);
  }

  public showDanmakuOrReaction(text: string, senderName: string): void {
    if (this.#disposed) return;
    if (isQuickReaction(text)) {
      const emoji = text.trim();
      const count = this.#coalescer.push(emoji);
      const existing = this.#activeReactionBadges.get(emoji);
      if (existing !== undefined) {
        window.clearTimeout(existing.timer);
        this.#danmakuTimers.delete(existing.timer);
        this.#timers.delete(existing.timer);
        existing.el.textContent = count > 1 ? `${emoji}×${count}` : emoji;
        existing.timer = this.#scheduleDanmaku(() => {
          existing.el.remove();
          this.#activeReactionBadges.delete(emoji);
        }, 1_100);
        return;
      }
      const badge = document.createElement("div");
      badge.className = "reaction";
      badge.textContent = count > 1 ? `${emoji}×${count}` : emoji;
      this.#danmakuLayer.append(badge);
      const timer = this.#scheduleDanmaku(() => {
        badge.remove();
        this.#activeReactionBadges.delete(emoji);
      }, 1_100);
      this.#activeReactionBadges.set(emoji, { el: badge, timer });
      return;
    }

    const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
    const laneHoldMs = reducedMotion ? 3_600 : 2_200;
    const now = Date.now();
    const track = this.#trackBusyUntil[0] <= this.#trackBusyUntil[1] ? 0 : 1;
    const delayMs = Math.max(0, this.#trackBusyUntil[track] - now);
    this.#trackBusyUntil[track] = now + delayMs + laneHoldMs;
    const trackTop = track === 0 ? "10%" : "17%";

    this.#scheduleDanmaku(() => {
      if (this.#cb.shouldRenderDanmaku?.() === false) return;
      const el = document.createElement("div");
      el.className = reducedMotion ? "danmaku static" : "danmaku";
      el.style.top = trackTop;
      el.textContent = `${senderName}: ${text}`;
      this.#danmakuLayer.append(el);
      if (reducedMotion) {
        this.#scheduleDanmaku(() => el.remove(), 3_500);
      } else {
        requestAnimationFrame(() => {
          if (!this.#disposed) {
            el.style.transform = `translateX(calc(-100vw - ${el.offsetWidth + 48}px))`;
          }
        });
        this.#scheduleDanmaku(() => el.remove(), 7_200);
      }
    }, delayMs);
  }

  async #ensureVisibleFromReplacedFullscreen(): Promise<boolean> {
    const fs = document.fullscreenElement;
    if (fs === null || !REPLACED_FS_TAGS.has(fs.tagName)) return true;
    if (typeof document.exitFullscreen !== "function") return false;
    try {
      await document.exitFullscreen();
      if (this.#disposed) return false;
      this.#mount();
      const after = document.fullscreenElement;
      return after === null || !REPLACED_FS_TAGS.has(after.tagName);
    } catch {
      return false;
    }
  }

  public async toggleDanmakuInput(): Promise<void> {
    if (this.#disposed) return;
    if (this.#danmakuForm !== null) {
      this.#danmakuForm.remove();
      this.#danmakuForm = null;
      return;
    }
    const visible = await this.#ensureVisibleFromReplacedFullscreen();
    if (!visible || this.#disposed || this.#danmakuForm !== null) return;
    const form = document.createElement("form");
    Object.assign(form.style, {
      position: "fixed",
      bottom: "28px",
      left: "50%",
      transform: "translateX(-50%)",
      display: "flex",
      flexWrap: "wrap",
      gap: "8px",
      maxWidth: "calc(100vw - 16px)",
      padding: "8px 14px",
      borderRadius: "999px",
      background: "var(--hud-bg)",
      border: "1px solid var(--hud-border)",
      backdropFilter: "blur(10px)",
      pointerEvents: "auto",
      boxShadow: "0 8px 28px rgba(0,0,0,0.35)",
    });
    const input = document.createElement("input");
    input.placeholder = "发弹幕，Enter 发送，Esc 关闭";
    input.setAttribute("aria-label", "发送弹幕");
    input.maxLength = 120;
    Object.assign(input.style, {
      width: "min(240px, 70vw)",
      minWidth: "0",
      flex: "1 1 120px",
      border: "none",
      outline: "none",
      background: "transparent",
      color: "var(--hud-fg)",
      fontSize: "14px",
    });
    form.append(input);
    form.onsubmit = (e) => {
      e.preventDefault();
      if (!e.isTrusted) return;
      const t = input.value.trim();
      if (t.length > 0) this.#cb.onSendDanmaku(t);
      form.remove();
      this.#danmakuForm = null;
    };
    input.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !e.isComposing) {
        form.remove();
        this.#danmakuForm = null;
        return;
      }
      e.stopPropagation();
    });
    input.addEventListener("keyup", (e) => e.stopPropagation());
    input.addEventListener("keypress", (e) => e.stopPropagation());
    this.#shadow.append(form);
    this.#danmakuForm = form;
    input.focus();
  }

  public showRemoteCursor(
    key: string,
    displayName: string,
    rawColor: string,
    x: number,
    y: number,
    isMediaRect: boolean,
  ): void {
    if (this.#disposed) return;
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) return;
    const rect = this.#resolveSpaceRect(isMediaRect);
    if (rect === null || rect.width <= 0 || rect.height <= 0) return;
    const safeColor = sanitizeHexColor(rawColor);
    const px = rect.left + x * rect.width;
    const py = rect.top + y * rect.height;

    this.clearRemoteCursor(key);
    const el = document.createElement("div");
    el.className = "cursor-pulse";
    const ring = document.createElement("span");
    ring.className = "cursor-ring";
    ring.style.backgroundColor = safeColor;
    const tag = document.createElement("span");
    tag.textContent = displayName;
    Object.assign(tag.style, {
      fontSize: "11px",
      fontWeight: "600",
      color: "var(--hud-fg)",
      backgroundColor: "var(--hud-bg)",
      padding: "1px 7px",
      borderRadius: "999px",
      border: `2px solid ${safeColor}`,
    });
    el.append(ring, tag);
    el.style.transform = `translate3d(${Math.round(px)}px, ${Math.round(py)}px, 0)`;
    this.#cursorLayer.append(el);
    const timer = this.#schedule(() => this.clearRemoteCursor(key), PULSE_LIFETIME_MS);
    this.#remoteCursors.set(key, { el, timer, isMediaRect });
  }

  public clearRemoteCursor(key: string): void {
    const entry = this.#remoteCursors.get(key);
    if (entry !== undefined) {
      window.clearTimeout(entry.timer);
      entry.el.remove();
      this.#remoteCursors.delete(key);
    }
  }

  public async togglePen(): Promise<void> {
    if (this.#disposed) return;
    if (this.#penEnabled) {
      this.#penEnabled = false;
      this.#canvas.style.pointerEvents = "none";
      this.#canvas.style.cursor = "default";
      this.#activeStrokeId = null;
      this.#activePoints = [];
      this.#penBar?.remove();
      this.#penBar = null;
      return;
    }
    const visible = await this.#ensureVisibleFromReplacedFullscreen();
    if (!visible || this.#disposed || this.#penEnabled) return;
    this.#penEnabled = true;
    this.#canvas.style.pointerEvents = "auto";
    this.#canvas.style.cursor = "crosshair";
    const bar = document.createElement("div");
    Object.assign(bar.style, {
      position: "fixed",
      top: "14px",
      left: "50%",
      transform: "translateX(-50%)",
      display: "flex",
      flexWrap: "wrap",
      justifyContent: "center",
      alignItems: "center",
      gap: "6px",
      maxWidth: "calc(100vw - 16px)",
      padding: "6px 10px",
      borderRadius: "16px",
      background: "var(--hud-bg)",
      border: "1px solid var(--hud-border)",
      pointerEvents: "auto",
      boxShadow: "0 8px 24px rgba(0,0,0,0.35)",
    });
    PEN_COLORS.forEach((c, idx) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.setAttribute("aria-label", `画笔颜色：${c.label}`);
      btn.setAttribute("aria-pressed", idx === this.#penColorIdx ? "true" : "false");
      Object.assign(btn.style, {
        width: "24px",
        height: "24px",
        borderRadius: "50%",
        backgroundColor: c.css,
        border: idx === this.#penColorIdx ? "2px solid var(--hud-fg)" : "2px solid rgba(0,0,0,0.5)",
        boxShadow: idx === this.#penColorIdx ? "0 0 0 2px var(--hud-bg)" : "none",
        cursor: "pointer",
      });
      btn.onclick = () => {
        this.#penColorIdx = idx;
        bar.querySelectorAll<HTMLButtonElement>("button[data-c]").forEach((b, i) => {
          const active = i === idx;
          b.setAttribute("aria-pressed", active ? "true" : "false");
          b.style.border = active ? "2px solid var(--hud-fg)" : "2px solid rgba(0,0,0,0.5)";
          b.style.boxShadow = active ? "0 0 0 2px var(--hud-bg)" : "none";
        });
      };
      btn.setAttribute("data-c", "1");
      bar.append(btn);
    });
    const clearBtn = document.createElement("button");
    clearBtn.className = "btn-ghost";
    clearBtn.type = "button";
    clearBtn.textContent = "清空我的笔迹";
    clearBtn.onclick = () => {
      for (const id of this.#localStrokeIds) {
        this.#cb.onPenClear(id);
        this.#strokes.delete(id);
      }
      this.#localStrokeIds.clear();
      this.#redrawStrokes();
    };
    const doneBtn = document.createElement("button");
    doneBtn.className = "btn";
    doneBtn.type = "button";
    doneBtn.style.padding = "4px 10px";
    doneBtn.style.minHeight = "30px";
    doneBtn.style.fontSize = "12px";
    doneBtn.textContent = "完成 (Alt+P)";
    doneBtn.onclick = () => this.togglePen();
    bar.append(clearBtn, doneBtn);
    this.#shadow.append(bar);
    this.#penBar = bar;
  }

  public addRemoteStroke(
    previewId: string,
    points: Array<{ x: number; y: number; pressure: number }>,
    rgb: { r: number; g: number; b: number },
    width: number,
    isMediaRect: boolean,
  ): void {
    if (this.#disposed) return;
    const now = Date.now();
    this.#strokes.set(previewId, {
      points: downsamplePoints(points, 512),
      rgb: {
        r: Math.max(0, Math.min(255, Math.round(rgb.r))),
        g: Math.max(0, Math.min(255, Math.round(rgb.g))),
        b: Math.max(0, Math.min(255, Math.round(rgb.b))),
      },
      width: Math.max(1, Math.min(32, width)),
      isMediaRect,
      createdAt: now,
      expiresAt: now + PEN_LIFETIME_MS,
    });
    this.#redrawStrokes();
  }

  public removeRemoteStroke(previewId: string): void {
    this.#strokes.delete(previewId);
    this.#redrawStrokes();
  }

  public clearMediaAnnotations(): void {
    this.#activeStrokeId = null;
    this.#activePoints = [];
    for (const [id, stroke] of this.#strokes) {
      if (stroke.isMediaRect) this.#strokes.delete(id);
    }
    for (const [key, cursor] of this.#remoteCursors) {
      if (cursor.isMediaRect) this.clearRemoteCursor(key);
    }
    this.#redrawStrokes();
  }

  public clearAllAnnotations(): void {
    this.#activeStrokeId = null;
    this.#activePoints = [];
    this.#strokes.clear();
    this.#localStrokeIds.clear();
    for (const key of [...this.#remoteCursors.keys()]) {
      this.clearRemoteCursor(key);
    }
    this.#redrawStrokes();
  }

  public dispose(): void {
    this.#disposed = true;
    window.clearInterval(this.#redrawInterval);
    document.removeEventListener("fullscreenchange", this.#onFullscreenChange);
    for (const id of this.#timers) window.clearTimeout(id);
    this.#timers.clear();
    this.#remoteCursors.clear();
    this.#activeReactionBadges.clear();
    this.#strokes.clear();
    this.#localStrokeIds.clear();
    this.#penEnabled = false;
    this.#penBar?.remove();
    this.#danmakuForm?.remove();
    this.#host.remove();
  }

  #bindCanvasDrawing(): void {
    this.#canvas.addEventListener("pointerdown", (e) => {
      if (!this.#penEnabled || !e.isTrusted) return;
      const rect = this.#cb.getAnchorRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      this.#activeStrokeId = safeRandomUuid();
      this.#activeStrokeIsMediaRect = rect.isMediaRect;
      this.#localStrokeIds.add(this.#activeStrokeId);
      this.#activePoints = [
        {
          x: Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)),
          y: Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)),
          pressure: Math.max(0.1, Math.min(1, e.pressure || 0.5)),
        },
      ];
      this.#canvas.setPointerCapture(e.pointerId);
    });
    this.#canvas.addEventListener("pointermove", (e) => {
      if (!this.#penEnabled || this.#activeStrokeId === null) return;
      const rect = this.#cb.getAnchorRect();
      if (
        rect.width <= 0 ||
        rect.height <= 0 ||
        rect.isMediaRect !== this.#activeStrokeIsMediaRect
      ) {
        // Coordinate space changed mid-gesture (e.g. video switched to a retired blob): cancel stroke
        const cancelledId = this.#activeStrokeId;
        this.#strokes.delete(cancelledId);
        this.#localStrokeIds.delete(cancelledId);
        this.#activeStrokeId = null;
        this.#activePoints = [];
        this.#redrawStrokes();
        this.#cb.onPenClear(cancelledId);
        return;
      }
      this.#activePoints.push({
        x: Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)),
        y: Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)),
        pressure: Math.max(0.1, Math.min(1, e.pressure || 0.5)),
      });
      const now = Date.now();
      const color = PEN_COLORS[this.#penColorIdx] ?? PEN_COLORS[0]!;
      const sampled = downsamplePoints(this.#activePoints, 512);
      this.#strokes.set(this.#activeStrokeId, {
        points: sampled,
        rgb: color.rgb,
        width: 4,
        isMediaRect: this.#activeStrokeIsMediaRect,
        createdAt: now,
        expiresAt: now + PEN_LIFETIME_MS,
      });
      this.#redrawStrokes();
      if (now - this.#lastStrokeEmitAt >= 50) {
        this.#lastStrokeEmitAt = now;
        this.#cb.onPenStroke({
          previewId: this.#activeStrokeId,
          points: sampled,
          rgb: color.rgb,
          width: 4,
          isMediaRect: this.#activeStrokeIsMediaRect,
          layoutWidth: rect.width,
          layoutHeight: rect.height,
        });
      }
    });
    const finish = () => {
      if (this.#activeStrokeId === null || this.#activePoints.length === 0) return;
      const color = PEN_COLORS[this.#penColorIdx] ?? PEN_COLORS[0]!;
      const rect = this.#cb.getAnchorRect();
      if (rect.width > 0 && rect.height > 0 && rect.isMediaRect === this.#activeStrokeIsMediaRect) {
        this.#cb.onPenStroke({
          previewId: this.#activeStrokeId,
          points: downsamplePoints(this.#activePoints, 512),
          rgb: color.rgb,
          width: 4,
          isMediaRect: this.#activeStrokeIsMediaRect,
          layoutWidth: rect.width,
          layoutHeight: rect.height,
        });
      } else {
        const cancelledId = this.#activeStrokeId;
        this.#strokes.delete(cancelledId);
        this.#localStrokeIds.delete(cancelledId);
        this.#redrawStrokes();
        this.#cb.onPenClear(cancelledId);
      }
      this.#activeStrokeId = null;
      this.#activePoints = [];
    };
    this.#canvas.addEventListener("pointerup", finish);
    this.#canvas.addEventListener("pointercancel", finish);
  }

  #redrawStrokes(): void {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const targetW = Math.round(window.innerWidth * dpr);
    const targetH = Math.round(window.innerHeight * dpr);
    if (this.#canvas.width !== targetW || this.#canvas.height !== targetH) {
      this.#canvas.width = targetW;
      this.#canvas.height = targetH;
    }
    const ctx = this.#canvas.getContext("2d");
    if (ctx === null) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);

    const now = Date.now();
    for (const [id, stroke] of this.#strokes) {
      const remaining = stroke.expiresAt - now;
      if (remaining <= 0) {
        this.#strokes.delete(id);
        this.#localStrokeIds.delete(id);
        continue;
      }
      if (stroke.points.length === 0) continue;
      const rect = this.#resolveSpaceRect(stroke.isMediaRect);
      if (rect === null) continue;
      const alpha = Math.max(0, Math.min(1, remaining / 1_500));
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.strokeStyle = `rgb(${stroke.rgb.r}, ${stroke.rgb.g}, ${stroke.rgb.b})`;
      ctx.lineWidth = stroke.width;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.beginPath();
      stroke.points.forEach((pt, idx) => {
        const px = rect.left + pt.x * rect.width;
        const py = rect.top + pt.y * rect.height;
        if (idx === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      });
      ctx.stroke();
      ctx.restore();
    }
  }
}
