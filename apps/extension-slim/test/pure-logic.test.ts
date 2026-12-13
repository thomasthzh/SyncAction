import { describe, expect, it } from "vitest";
import {
  buildMediaPointerAnchor,
  decodeMediaPointerAnchor,
  matchesMediaAnnotation,
} from "../src/shared/media-anchor.js";
import { pruneStaleTabBindings } from "../src/background/recover.js";
import {
  canonicalBoundDocumentUrl,
  normalizeNavUrl,
  sameBoundDocumentUrl,
  TabEchoGuard,
} from "../src/background/tabs.js";
import { BlobSourceGuard } from "../src/page/blob-guard.js";
import type { MediaTarget, PlaybackGroupSnapshot } from "@syncaction/protocol";
import {
  followsObservation,
  continuousFollow,
  planDriftCorrection,
  type DriftTrackerState,
} from "../src/page/drift.js";
import { assertSafeServerOrigin } from "../src/wire/http.js";
import {
  downsamplePoints,
  isQuickReaction,
  pickContrastText,
  ReactionCoalescer,
  safeRandomUuid,
  sanitizeHexColor,
} from "../src/page/hud.js";

const baseObs = (
  overrides: Partial<{
    positionMs: number;
    paused: boolean;
    playbackRate: number;
    ended: boolean;
    buffering: boolean;
  }> = {},
) => ({
  observedAtClientMs: 1_000,
  positionMs: 10_000,
  paused: false,
  playbackRate: 1,
  ended: false,
  buffering: false,
  ...overrides,
});

const freshTracker: DriftTrackerState = { overEscalateSinceMs: null, lastAutoSeekAtMs: 0 };

describe("planDriftCorrection", () => {
  it("stays silent when |e| < 300ms and restores leaderRate if nudged", () => {
    const noop = planDriftCorrection({
      leader: baseObs({ positionMs: 10_200 }),
      local: baseObs({ positionMs: 10_000 }),
      durationMs: 120_000,
      elapsedSinceUpdateMs: 0,
      isGrace: false,
      nowMs: 5_000,
      tracker: freshTracker,
    });
    expect(noop.seekToMs).toBeUndefined();
    expect(noop.playbackRate).toBeUndefined();
    expect(noop.play).toBeUndefined();
    expect(noop.pause).toBeUndefined();

    const restore = planDriftCorrection({
      leader: baseObs({ positionMs: 10_100, playbackRate: 2 }),
      local: baseObs({ positionMs: 10_000, playbackRate: 2.1 }),
      durationMs: 120_000,
      elapsedSinceUpdateMs: 0,
      isGrace: false,
      nowMs: 5_000,
      tracker: freshTracker,
    });
    expect(restore.playbackRate).toBe(2);
    expect(restore.seekToMs).toBeUndefined();
  });

  it("nudges rate proportionally to 2x leader and escalates only after continuous |e| > 750ms for 4s", () => {
    const nudge = planDriftCorrection({
      leader: baseObs({ positionMs: 11_000, playbackRate: 2 }),
      local: baseObs({ positionMs: 10_000, playbackRate: 2 }),
      durationMs: 120_000,
      elapsedSinceUpdateMs: 0,
      isGrace: false,
      nowMs: 5_000,
      tracker: freshTracker,
    });
    expect(nudge.playbackRate).toBe(2.1);
    expect(nudge.seekToMs).toBeUndefined();
    expect(nudge.nextTracker.overEscalateSinceMs).toBe(5_000);

    // Dip below 750ms resets escalation timer
    const dipped = planDriftCorrection({
      leader: baseObs({ positionMs: 10_500, playbackRate: 1 }),
      local: baseObs({ positionMs: 10_000, playbackRate: 1.05 }),
      durationMs: 120_000,
      elapsedSinceUpdateMs: 0,
      isGrace: false,
      nowMs: 8_500,
      tracker: { overEscalateSinceMs: 5_000, lastAutoSeekAtMs: 0 },
    });
    expect(dipped.seekToMs).toBeUndefined();
    expect(dipped.nextTracker.overEscalateSinceMs).toBeNull();

    // Continuous > 750ms for >= 4s escalates to SEEK + restores leader rate
    const escalated = planDriftCorrection({
      leader: baseObs({ positionMs: 11_000, playbackRate: 1 }),
      local: baseObs({ positionMs: 10_000, playbackRate: 1.05 }),
      durationMs: 120_000,
      elapsedSinceUpdateMs: 0,
      isGrace: false,
      nowMs: 9_500,
      tracker: { overEscalateSinceMs: 5_000, lastAutoSeekAtMs: 0 },
    });
    expect(escalated.seekToMs).toBe(11_000);
    expect(escalated.playbackRate).toBe(1);
  });

  it("hard seeks when |e| > 1500ms, clamps to [0, durationMs], and respects 2s cooldown", () => {
    const seek = planDriftCorrection({
      leader: baseObs({ positionMs: 150_000 }),
      local: baseObs({ positionMs: 10_000 }),
      durationMs: 120_000,
      elapsedSinceUpdateMs: 0,
      isGrace: false,
      nowMs: 10_000,
      tracker: freshTracker,
    });
    expect(seek.seekToMs).toBe(120_000);

    const cooledDown = planDriftCorrection({
      leader: baseObs({ positionMs: 15_000 }),
      local: baseObs({ positionMs: 10_000 }),
      durationMs: 120_000,
      elapsedSinceUpdateMs: 0,
      isGrace: false,
      nowMs: 11_000,
      tracker: seek.nextTracker,
    });
    expect(cooledDown.seekToMs).toBeUndefined();
  });

  it("issues compound SEEK + PLAY when leader is playing and follower is paused >1500ms behind", () => {
    const plan = planDriftCorrection({
      leader: baseObs({ positionMs: 30_000, paused: false }),
      local: baseObs({ positionMs: 5_000, paused: true }),
      durationMs: 120_000,
      elapsedSinceUpdateMs: 0,
      isGrace: false,
      nowMs: 10_000,
      tracker: freshTracker,
    });
    expect(plan.seekToMs).toBe(30_000);
    expect(plan.play).toBe(true);
  });

  it("never rate-nudges when both paused and restores nudged rate on freeze/grace", () => {
    const bothPaused = planDriftCorrection({
      leader: baseObs({ positionMs: 10_800, paused: true, playbackRate: 1 }),
      local: baseObs({ positionMs: 10_000, paused: true, playbackRate: 1 }),
      durationMs: 120_000,
      elapsedSinceUpdateMs: 0,
      isGrace: false,
      nowMs: 10_000,
      tracker: freshTracker,
    });
    expect(bothPaused.seekToMs).toBe(10_800);
    expect(bothPaused.playbackRate).toBeUndefined();

    const graceRestore = planDriftCorrection({
      leader: baseObs({ positionMs: 20_000, playbackRate: 1.5 }),
      local: baseObs({ positionMs: 10_000, playbackRate: 1.575 }),
      durationMs: 120_000,
      elapsedSinceUpdateMs: 0,
      isGrace: true,
      nowMs: 10_000,
      tracker: freshTracker,
    });
    expect(graceRestore.seekToMs).toBeUndefined();
    expect(graceRestore.playbackRate).toBe(1.5);
  });
});

describe("TabEchoGuard & normalizeNavUrl", () => {
  it("strips tracking params, preserves business params, and equates Bilibili ?p=1", () => {
    expect(normalizeNavUrl("https://www.bilibili.com/video/BV1xx?p=3&vd_source=abc#reply")).toBe(
      "https://www.bilibili.com/video/BV1xx?p=3",
    );
    expect(normalizeNavUrl("https://www.bilibili.com/video/BV1xx?p=1&spm_id_from=333")).toBe(
      normalizeNavUrl("https://www.bilibili.com/video/BV1xx"),
    );
    expect(normalizeNavUrl("https://example.com/watch?id=42&list=PL123&utm_source=x")).toBe(
      "https://example.com/watch?id=42&list=PL123",
    );
    const biliSlash = "https://www.bilibili.com/video/BV1xx411c7mD/?vd_source=abc&spm_id_from=333";
    const ytList = "https://www.youtube.com/watch?v=abc&list=PL123&utm_source=x&fbclid=y";
    expect(canonicalBoundDocumentUrl(biliSlash)).toBe(
      "https://www.bilibili.com/video/BV1xx411c7mD/",
    );
    expect(sameBoundDocumentUrl(biliSlash, canonicalBoundDocumentUrl(biliSlash))).toBe(true);
    expect(canonicalBoundDocumentUrl(ytList)).toBe(
      "https://www.youtube.com/watch?v=abc&list=PL123",
    );
    expect(sameBoundDocumentUrl(ytList, canonicalBoundDocumentUrl(ytList))).toBe(true);
  });

  it("consumes exact tab+logicalTabId echo once and never swallows another tab or logicalTabId", () => {
    const guard = new TabEchoGuard();
    guard.register(10, "log-1", "https://www.bilibili.com/video/BV1xx?p=2", 1_000);
    expect(
      guard.consumeIfEcho(11, "https://www.bilibili.com/video/BV1xx?p=2", "log-1", 1_200),
    ).toBe(false);
    expect(
      guard.consumeIfEcho(10, "https://www.bilibili.com/video/BV1xx?p=2", "log-2", 1_200),
    ).toBe(false);
    expect(
      guard.consumeIfEcho(
        10,
        "https://www.bilibili.com/video/BV1xx?p=2&vd_source=abc",
        "log-1",
        1_200,
      ),
    ).toBe(true);
    expect(
      guard.consumeIfEcho(10, "https://www.bilibili.com/video/BV1xx?p=2", "log-1", 1_300),
    ).toBe(false);
  });
});

describe("pruneStaleTabBindings (MV3 SW recovery)", () => {
  it("drops closed tabs and URL-diverged bindings without guessing private tabs", () => {
    const pruned = pruneStaleTabBindings(
      { "10": "log-active", "11": "log-closed", "12": "log-diverged" },
      [
        { id: 10, url: "https://www.bilibili.com/video/BV1xx?vd_source=1" },
        { id: 11, url: "https://example.com" },
        { id: 12, url: "https://www.google.com/search?q=private" },
        { id: 99, url: "https://www.bilibili.com/video/BV1xx" },
      ],
      [
        {
          id: "log-active",
          url: "https://www.bilibili.com/video/BV1xx",
          closedAtSeq: null,
        },
        {
          id: "log-closed",
          url: "https://example.com",
          closedAtSeq: 2,
        },
        {
          id: "log-diverged",
          url: "https://www.bilibili.com/video/BV2yy",
          closedAtSeq: null,
        },
      ],
    );
    expect([...pruned.entries()]).toEqual([[10, "log-active"]]);

    // Preserves same-origin offline navigation for leader tabs while still dropping cross-origin or follower drift
    const prunedLeader = pruneStaleTabBindings(
      { "20": "log-leader", "21": "log-leader-xo", "22": "log-follower" },
      [
        { id: 20, url: "https://www.bilibili.com/bangumi/play/ep2" },
        { id: 21, url: "https://private.example.com/mail" },
        { id: 22, url: "https://www.bilibili.com/bangumi/play/ep2" },
      ],
      [
        { id: "log-leader", url: "https://www.bilibili.com/bangumi/play/ep1", closedAtSeq: null },
        {
          id: "log-leader-xo",
          url: "https://www.bilibili.com/bangumi/play/ep1",
          closedAtSeq: null,
        },
        { id: "log-follower", url: "https://www.bilibili.com/bangumi/play/ep1", closedAtSeq: null },
      ],
      ["log-leader", "log-leader-xo"],
    );
    expect([...prunedLeader.entries()]).toEqual([[20, "log-leader"]]);

    // Preserves follower binding on prior episode or in-flight pendingUrl navigation
    const prunedFollower = pruneStaleTabBindings(
      { "30": "log-shared", "31": "log-inflight" },
      [
        { id: 30, url: "https://www.bilibili.com/bangumi/play/ep1" },
        {
          id: 31,
          url: "https://www.bilibili.com/bangumi/play/ep1",
          pendingUrl: "https://www.bilibili.com/bangumi/play/ep2",
        },
      ],
      [
        { id: "log-shared", url: "https://www.bilibili.com/bangumi/play/ep2", closedAtSeq: null },
        { id: "log-inflight", url: "https://www.bilibili.com/bangumi/play/ep3", closedAtSeq: null },
      ],
      [],
      {
        "30": "https://www.bilibili.com/bangumi/play/ep1",
        "31": "https://www.bilibili.com/bangumi/play/ep2",
      },
    );
    expect([...prunedFollower.entries()]).toEqual([
      [30, "log-shared"],
      [31, "log-inflight"],
    ]);
  });
});

describe("HUD helpers (ReactionCoalescer, sanitizeHexColor, downsamplePoints)", () => {
  it("coalesces identical quick reactions within 800ms into a multiplier", () => {
    const c = new ReactionCoalescer();
    expect(isQuickReaction("😂")).toBe(true);
    expect(isQuickReaction("哈哈哈")).toBe(false);
    expect(c.push("😂", 1_000)).toBe(1);
    expect(c.push("😂", 1_400)).toBe(2);
    expect(c.push("😂", 1_750)).toBe(3);
    expect(c.push("😂", 2_700)).toBe(1);
  });

  it("sanitizes hex colors, picks accessible contrast text, and generates RFC4122 v4 UUIDs", () => {
    expect(sanitizeHexColor("#8bd8bf")).toBe("#8bd8bf");
    expect(sanitizeHexColor("red; background:url(javascript:alert(1))")).toBe("#176657");
    expect(pickContrastText("#ffffff")).toBe("#11201b");
    expect(pickContrastText("#176657")).toBe("#ffffff");
    expect(safeRandomUuid()).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu,
    );
  });

  it("preserves SPA hash routes in normalizeNavUrl while stripping plain anchors", () => {
    expect(normalizeNavUrl("https://app.example.com/?utm_source=x#/watch/1")).toBe(
      "https://app.example.com#/watch/1",
    );
    expect(normalizeNavUrl("https://app.example.com/#/watch/1")).not.toBe(
      normalizeNavUrl("https://app.example.com/#/watch/2"),
    );
  });

  it("downsamples stroke points to <= 512 while preserving start and end points", () => {
    const pts = Array.from({ length: 1_200 }, (_, i) => ({ x: i, y: i, pressure: 0.5 }));
    const sampled = downsamplePoints(pts, 512);
    expect(sampled.length).toBe(512);
    expect(sampled[0]).toEqual(pts[0]);
    expect(sampled[511]).toEqual(pts[1_199]);
  });

  it("round-trips media pointer anchor encoding and decoding", () => {
    const anchor = buildMediaPointerAnchor(
      { provider: "BILIBILI", mediaKey: "bilibili:BV1xx:p2" },
      0.5,
      0.5,
    );
    expect(anchor).not.toBeNull();
    expect(decodeMediaPointerAnchor(anchor!.path)).toEqual({
      provider: "BILIBILI",
      mediaKey: "bilibili:BV1xx:p2",
    });
  });

  it("enforces fail-closed media annotation matching and preserves document-selecting params like ?mid=", () => {
    // Media-anchored marks MUST carry a matching mediaKey
    expect(matchesMediaAnnotation(true, undefined, "bilibili:BV1xx")).toBe(false);
    expect(matchesMediaAnnotation(true, "bilibili:BV2yy", "bilibili:BV1xx")).toBe(false);
    expect(matchesMediaAnnotation(true, "bilibili:BV1xx", "bilibili:BV1xx")).toBe(true);
    expect(matchesMediaAnnotation(false, undefined, undefined)).toBe(true);

    // Distinct ?mid= and hash-routed documents must NOT collide in normalizeNavUrl
    expect(normalizeNavUrl("https://site.example.com/message?mid=1")).not.toBe(
      normalizeNavUrl("https://site.example.com/message?mid=2"),
    );
    expect(normalizeNavUrl("https://site.example.com/mail/#inbox/1")).not.toBe(
      normalizeNavUrl("https://site.example.com/mail/#inbox/2"),
    );

    // MV3 recovery preserves stateful fragments, trailing slash, and non-tracking query order
    // while tolerating pure in-page section anchors (#reply) consistently with live navigation
    const prunedFrag = pruneStaleTabBindings(
      { "7": "alpha", "8": "watch" },
      [
        { id: 7, url: "https://example.test/app#document=beta" },
        { id: 8, url: "https://www.bilibili.com/bangumi/play/ep2#reply" },
      ],
      [
        { id: "alpha", url: "https://example.test/app#document=alpha", closedAtSeq: null },
        { id: "watch", url: "https://www.bilibili.com/bangumi/play/ep2", closedAtSeq: null },
      ],
    );
    expect([...prunedFrag.entries()]).toEqual([[8, "watch"]]);
    expect(
      sameBoundDocumentUrl(
        "https://example.test/doc?id=public&id=private",
        "https://example.test/doc?id=private&id=public",
      ),
    ).toBe(false);
    expect(sameBoundDocumentUrl("https://example.test/doc", "https://example.test/doc/")).toBe(
      false,
    );
    expect(
      sameBoundDocumentUrl("https://app.test/watch#episode-1", "https://app.test/watch#episode-2"),
    ).toBe(false);
    expect(
      sameBoundDocumentUrl(
        "https://www.bilibili.com/video/BV1xx?p=1&p=2",
        "https://www.bilibili.com/video/BV1xx?p=2&p=1",
      ),
    ).toBe(false);
    expect(
      new BlobSourceGuard("https://example.test/app#document=alpha").wouldChangeDocument(
        "https://example.test/app#document=beta",
      ),
    ).toBe(true);
    expect(
      new BlobSourceGuard("https://example.test/watch?id=public&id=private").wouldChangeDocument(
        "https://example.test/watch?id=private&id=public",
      ),
    ).toBe(true);
  });
});

describe("BlobSourceGuard (pre-init probe, quality swaps, and SPA episode transitions)", () => {
  it("preserves live blob across cold-start probe -> init -> probe -> heartbeat", () => {
    const ep1 = "https://www.bilibili.com/bangumi/play/ep123";
    const guard = new BlobSourceGuard(ep1);
    const a1 = {
      currentSrc: "blob:https://www.bilibili.com/a1",
      provider: "HTML5",
      mediaKey: "html5:bilibili-ep123",
    };

    // 1. Pre-init probe (#startWatchingTab) accepts live blob
    expect(guard.isAmbiguousOrSuperseded(a1, ep1)).toBe(false);
    guard.recordProbeAccepted(a1.currentSrc, ep1);

    // 2. First slim.page.init on the same URL must NOT supersede the live blob
    expect(guard.onPageInit(ep1)).toBe(false);
    guard.recordBound(a1, ep1);

    // 3. Subsequent probe and heartbeat on the same URL still accept the same blob
    expect(guard.isAmbiguousOrSuperseded(a1, ep1)).toBe(false);
    expect(guard.isAmbiguousOrSuperseded(a1, `${ep1}?utm_source=share`)).toBe(false);
  });

  it("retires all quality-swapped blobs (A1, A2) on SPA episode navigation while accepting new episode blob B1", () => {
    const ep1 = "https://www.bilibili.com/bangumi/play/ep1";
    const ep2 = "https://www.bilibili.com/bangumi/play/ep2";
    const guard = new BlobSourceGuard(ep1);
    const a1 = {
      currentSrc: "blob:https://www.bilibili.com/a1",
      provider: "HTML5",
      mediaKey: "html5:bilibili-ep1",
    };
    const a2 = {
      currentSrc: "blob:https://www.bilibili.com/a2",
      provider: "HTML5",
      mediaKey: "html5:bilibili-ep1",
    };
    const b1 = {
      currentSrc: "blob:https://www.bilibili.com/b1",
      provider: "HTML5",
      mediaKey: "html5:bilibili-ep2",
    };

    guard.onPageInit(ep1);
    guard.recordBound(a1, ep1);
    // Only the viewer can confirm an ambiguous quality swap.
    expect(guard.isAmbiguousOrSuperseded(a2, `${ep1}?utm_source=share`)).toBe(true);
    expect(guard.confirmReplacement(a2.currentSrc, ep1)).toBe(true);
    guard.recordBound(a2, `${ep1}?utm_source=share`);

    // Early probe after SPA navigation to ep2 (before init) rejects both A1 and A2
    expect(guard.isAmbiguousOrSuperseded({ ...a1, mediaKey: "html5:bilibili-ep2" }, ep2)).toBe(
      true,
    );
    expect(guard.isAmbiguousOrSuperseded({ ...a2, mediaKey: "html5:bilibili-ep2" }, ep2)).toBe(
      true,
    );

    // Post-init on ep2 permanently supersedes both A1 and A2, while accepting B1
    expect(guard.onPageInit(ep2)).toBe(true);
    expect(guard.isAmbiguousOrSuperseded({ ...a1, mediaKey: "html5:bilibili-ep2" }, ep2)).toBe(
      true,
    );
    expect(guard.isAmbiguousOrSuperseded({ ...a2, mediaKey: "html5:bilibili-ep2" }, ep2)).toBe(
      true,
    );
    expect(guard.isAmbiguousOrSuperseded(b1, ep2)).toBe(false);
    guard.recordBound(b1, ep2);
    expect(guard.isAmbiguousOrSuperseded(b1, ep2)).toBe(false);

    // Ordinary in-page section anchor (#reply) on the same Bilibili episode must preserve B1
    const ep2Reply = `${ep2}#reply`;
    expect(guard.isAmbiguousOrSuperseded(b1, ep2Reply)).toBe(false);
    expect(guard.onPageInit(ep2Reply)).toBe(false);
    expect(guard.isAmbiguousOrSuperseded(b1, ep2Reply)).toBe(false);
    expect(guard.isAmbiguousOrSuperseded(b1, ep2)).toBe(false);

    // Returning A -> B -> A with A's cached blob must reject B's blob on A while re-accepting A's blob on A
    expect(guard.onPageInit(ep1)).toBe(true);
    expect(guard.isAmbiguousOrSuperseded({ ...b1, mediaKey: "html5:bilibili-ep1" }, ep1)).toBe(
      true,
    );
    expect(guard.isAmbiguousOrSuperseded(a1, ep1)).toBe(false);
  });

  it("handles both URL-first and media-first episode transitions while rejecting quality swaps on ep2", () => {
    const ep1 = "https://www.bilibili.com/bangumi/play/ep1";
    const ep2 = "https://www.bilibili.com/bangumi/play/ep2";
    const a1 = {
      currentSrc: "blob:https://www.bilibili.com/a1",
      provider: "HTML5",
      mediaKey: "html5:bilibili-ep1",
      durationMs: 60_000,
    };
    const b1OnEp1 = {
      currentSrc: "blob:https://www.bilibili.com/b1",
      provider: "HTML5",
      mediaKey: "html5:bilibili-ep1",
      durationMs: 61_000,
    };
    const b1OnEp2 = {
      currentSrc: "blob:https://www.bilibili.com/b1",
      provider: "HTML5",
      mediaKey: "html5:bilibili-ep2",
      durationMs: 61_000,
    };

    // Media-first: cross-duration ep2 preload (61s vs 60s) is blocked on ep1 (no probe/sync leak)
    // and accepted immediately once ep2 initializes
    const mediaFirst = new BlobSourceGuard(ep1);
    mediaFirst.onPageInit(ep1);
    mediaFirst.recordBound(a1, ep1);
    expect(mediaFirst.isAmbiguousOrSuperseded(b1OnEp1, ep1)).toBe(true);
    mediaFirst.recordProbeAccepted(b1OnEp1.currentSrc, ep1);
    mediaFirst.recordBound(b1OnEp1, ep1);
    expect(mediaFirst.onPageInit(ep2)).toBe(true);
    expect(mediaFirst.isAmbiguousOrSuperseded(b1OnEp2, ep2)).toBe(false);
    mediaFirst.recordBound(b1OnEp2, ep2);
    expect(mediaFirst.isAmbiguousOrSuperseded(b1OnEp2, ep2)).toBe(false);
    expect(mediaFirst.isAmbiguousOrSuperseded({ ...a1, mediaKey: "html5:bilibili-ep2" }, ep2)).toBe(
      true,
    );
    expect(mediaFirst.onPageInit(ep1)).toBe(true);
    expect(mediaFirst.isAmbiguousOrSuperseded(a1, ep1)).toBe(false);

    // Generic HTML5 same-duration quality swap A1 -> A2 stays accepted on A and rejected on B
    const gen = new BlobSourceGuard("https://app.test/a");
    gen.onPageInit("https://app.test/a");
    const ga1 = {
      currentSrc: "blob:https://app.test/a1",
      provider: "HTML5",
      mediaKey: "html5:1234567",
      durationMs: 60_000,
    };
    const ga2 = {
      currentSrc: "blob:https://app.test/a2",
      provider: "HTML5",
      mediaKey: "html5:1234567",
      durationMs: 60_000,
    };
    gen.recordBound(ga1, "https://app.test/a");
    expect(gen.isAmbiguousOrSuperseded(ga2, "https://app.test/a")).toBe(true);
    expect(gen.confirmReplacement(ga2.currentSrc, "https://app.test/a")).toBe(true);
    gen.recordBound(ga2, "https://app.test/a");
    gen.onPageInit("https://app.test/b");
    expect(gen.isAmbiguousOrSuperseded(ga2, "https://app.test/b")).toBe(true);
  });

  it("rejects ep2 blob on ep3 after rapid ep1 -> ep2 (probe only, no init) -> ep3 navigation", () => {
    const ep1 = "https://www.bilibili.com/bangumi/play/ep1";
    const ep2 = "https://www.bilibili.com/bangumi/play/ep2";
    const ep3 = "https://www.bilibili.com/bangumi/play/ep3";
    const guard = new BlobSourceGuard(ep1);
    const a1 = {
      currentSrc: "blob:https://www.bilibili.com/ep1",
      provider: "HTML5",
      mediaKey: "html5:bilibili-ep1",
    };
    const b1 = {
      currentSrc: "blob:https://www.bilibili.com/ep2",
      provider: "HTML5",
      mediaKey: "html5:bilibili-ep2",
    };

    guard.onPageInit(ep1);
    guard.recordBound(a1, ep1);

    // Move to ep2, probe B1 without receiving slim.page.init for ep2
    expect(guard.isAmbiguousOrSuperseded(b1, ep2)).toBe(false);
    guard.recordProbeAccepted(b1.currentSrc, ep2);

    // Rapidly move to ep3 while player still holds ep2's blob B1
    const staleOnEp3 = { ...b1, mediaKey: "html5:bilibili-ep3" };
    expect(guard.isAmbiguousOrSuperseded(staleOnEp3, ep3)).toBe(true);
    expect(guard.onPageInit(ep3)).toBe(true);
    expect(guard.isAmbiguousOrSuperseded(staleOnEp3, ep3)).toBe(true);
  });

  const a = "https://www.bilibili.com/bangumi/play/ep1";
  const b = "https://www.bilibili.com/bangumi/play/ep2";
  const first = {
    currentSrc: "blob:https://www.bilibili.com/1",
    provider: "HTML5",
    mediaKey: "html5:bilibili-ep1",
    durationMs: 60_000,
  };
  it.each([60000, 60100, 60200, 60201, 60400, 61000])(
    "does not lock an early %i ms source to the old episode",
    (durationMs) => {
      const guard = new BlobSourceGuard(a);
      guard.recordBound(first, a);
      const second = { ...first, currentSrc: "blob:https://www.bilibili.com/2", durationMs };
      for (let n = 0; n < 3; n++) {
        guard.recordBound(second, a);
        guard.recordProbeAccepted(second.currentSrc, a);
        guard.onPageInit(a + "#reply");
        expect(guard.decision(second.currentSrc, a)).toBe("confirm");
      }
      expect(guard.confirmReplacement(second.currentSrc, b)).toBe(false);
      expect(guard.onPageInit(b)).toBe(true);
      expect(guard.decision(second.currentSrc, b)).toBe("ready");
      guard.recordBound(second, b);
      expect(guard.decision(first.currentSrc, b)).toBe("blocked");
      expect(guard.confirmReplacement(first.currentSrc, b)).toBe(false);
      expect(guard.onPageInit(a)).toBe(true);
      expect(guard.decision(first.currentSrc, a)).toBe("ready");
      expect(guard.decision(second.currentSrc, a)).toBe("blocked");
    },
  );
  it("does not promote preroll or an HTTPS-to-blob swap on time, probe or repeated init", () => {
    const guard = new BlobSourceGuard(a);
    guard.recordBound({ ...first, currentSrc: "https://cdn.test/ad.mp4", durationMs: 15000 }, a);
    const movie = { ...first, durationMs: 1_800_000 };
    guard.recordBound(movie, a);
    guard.onPageInit(a);
    guard.recordProbeAccepted(movie.currentSrc, a);
    expect(guard.decision(movie.currentSrc, a)).toBe("confirm");
    expect(guard.decision("", a)).toBe("blocked");
    expect(guard.confirmReplacement(movie.currentSrc, a)).toBe(true);
    expect(guard.confirmReplacement(movie.currentSrc, a)).toBe(false);
    expect(guard.decision(movie.currentSrc, a)).toBe("ready");
    guard.onPageInit(b);
    expect(guard.decision(movie.currentSrc, b)).toBe("blocked");
  });
  it("keeps episode ownership across time links without weakening document admission", () => {
    const guard = new BlobSourceGuard(a);
    guard.recordBound(first, a);
    for (const suffix of ["?t=32", "#t=32", "/", "?start_progress=5"]) {
      const next = a + suffix;
      expect(guard.wouldChangeDocument(next)).toBe(true);
      guard.onPageInit(next);
      expect(guard.decision(first.currentSrc, next)).toBe("ready");
      expect(guard.decision("blob:new", next)).toBe("confirm");
    }
    expect(guard.decision("blob:new", b)).toBe("ready");
    expect(guard.decision(first.currentSrc, a + "?cid=9")).toBe("blocked");
  });
  it("keeps multiple preloaded variants unowned until arrival", () => {
    const guard = new BlobSourceGuard(a);
    guard.recordBound(first, a);
    const next = [
      { ...first, currentSrc: "blob:b", durationMs: 60400 },
      { ...first, currentSrc: "blob:b2", durationMs: 60100 },
    ];
    for (const candidate of next) guard.recordBound(candidate, a);
    guard.onPageInit(b);
    for (const candidate of next) expect(guard.decision(candidate.currentSrc, b)).toBe("ready");
  });
});

describe("truthful playback confirmation", () => {
  const target = {
    provider: "HTML5",
    logicalTabId: "tab",
    frameKey: "top",
    mediaKey: "html5:test",
    documentRevision: { roomEpoch: 1, tabUpdatedAtSeq: 1 },
    durationMs: 60_000,
  } as MediaTarget;
  const sample = baseObs({ paused: true, positionMs: 30000 });
  const g = {
    observed: sample,
    status: "PAUSED",
    target,
    observedAtServerMs: 2000,
    playbackGroupId: "one",
    leaderDeviceId: "lead",
  } as PlaybackGroupSnapshot;
  it.each([0, 100, 299, 300, 301, 2500, 3000, 3001])(
    "paused drift %i ms uses the same threshold as seek",
    (delta) => {
      const local = { ...sample, positionMs: sample.positionMs + delta };
      const correction = planDriftCorrection({
        leader: sample,
        local,
        durationMs: 60000,
        nowMs: 5000,
        elapsedSinceUpdateMs: 0,
        isGrace: false,
        tracker: freshTracker,
      });
      expect(followsObservation(g, target, local, 0)).toBe(delta < 300);
      expect(followsObservation(g, target, local, 0)).toBe(correction.seekToMs === undefined);
    },
  );
  it("never confirms missing, mismatched, buffering or paused-vs-playing samples", () => {
    for (const obs of [
      { paused: false },
      { ended: true },
      { buffering: true },
      { playbackRate: 1.5 },
    ])
      expect(followsObservation(g, target, { ...sample, ...obs }, 0)).toBe(false);
    for (const t of [
      { frameKey: "frame:2" },
      { mediaKey: "html5:else" },
      { documentRevision: { roomEpoch: 1, tabUpdatedAtSeq: 2 } },
      { durationMs: 67000 },
    ])
      expect(followsObservation(g, { ...target, ...t }, sample, 0)).toBe(false);
    expect(followsObservation({ ...g, observed: null }, target, sample, 0)).toBe(false);
    expect(followsObservation({ ...g, status: "LEADER_GRACE" }, target, sample, 0)).toBe(false);
  });
  it("does not renew an old leader sample even when both clocks are paused", () => {
    expect(followsObservation(g, target, sample, 4499)).toBe(true);
    for (const age of [4500, 9000, Infinity, Number.NaN])
      expect(followsObservation(g, target, sample, age)).toBe(false);
  });
  it("retains a running clock tick but retracts on a new seek, group or leader", () => {
    const moving = { ...g, status: "PLAYING" as const, observed: baseObs({ playbackRate: 2 }) };
    const tick = {
      ...moving,
      observedAtServerMs: 4000,
      observed: baseObs({ positionMs: 14000, playbackRate: 2 }),
    };
    expect(continuousFollow(moving, tick)).toBe(true);
    expect(
      continuousFollow(moving, { ...tick, observed: { ...tick.observed, positionMs: 15000 } }),
    ).toBe(false);
    expect(
      continuousFollow(g, {
        ...g,
        playbackGroupId: "other" as PlaybackGroupSnapshot["playbackGroupId"],
      }),
    ).toBe(false);
    expect(
      continuousFollow(g, {
        ...g,
        leaderDeviceId: "other" as PlaybackGroupSnapshot["leaderDeviceId"],
      }),
    ).toBe(false);
    expect(continuousFollow(g, undefined)).toBe(false);
  });
});

describe("assertSafeServerOrigin (TLS enforcement)", () => {
  it("allows HTTPS and loopback HTTP origins while rejecting cleartext remote HTTP", () => {
    expect(assertSafeServerOrigin("https://syncaction.thomasthzh.top/")).toBe(
      "https://syncaction.thomasthzh.top",
    );
    expect(assertSafeServerOrigin("http://localhost:3000/")).toBe("http://localhost:3000");
    expect(assertSafeServerOrigin("http://127.0.0.1:8787")).toBe("http://127.0.0.1:8787");
    expect(assertSafeServerOrigin("http://[::1]:8787")).toBe("http://[::1]:8787");
    expect(() => assertSafeServerOrigin("http://syncaction.example.com")).toThrow();
    expect(() => assertSafeServerOrigin("http://192.168.1.10:3000")).toThrow();
    expect(() => assertSafeServerOrigin("javascript:alert(1)")).toThrow();
  });
});
