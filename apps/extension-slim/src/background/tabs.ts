/**
 * Option C Gentle Tab Manager:
 * - Local tab close / drag NEVER sends tab.close to the room.
 * - Per-tab, per-logicalTabId, per-generation exact echo matching (NO global sleep).
 * - Blacklist tracking-param stripping (preserves business query params & Bilibili p=1 equivalence).
 * - Optional window-scoped local chrome.tabGroups visual grouping.
 */

const TRACKING_PARAMS = new Set([
  "vd_source",
  "spm_id_from",
  "from_spmid",
  "share_source",
  "share_medium",
  "share_plat",
  "share_session_id",
  "share_tag",
  "unique_k",
  "buvid",
  "is_story_h5",
  "fbclid",
  "gclid",
]);

export interface ExpectedNavigationEcho {
  tabId: number;
  logicalTabId: string;
  generation: number;
  expectedUrl: string;
  deadlineMs: number;
}

export class TabEchoGuard {
  #expected = new Map<number, ExpectedNavigationEcho>();
  #generation = 0;

  public register(
    tabId: number,
    logicalTabId: string,
    expectedUrl: string,
    nowMs: number = Date.now(),
    ttlMs = 3_000,
  ): number {
    const generation = ++this.#generation;
    this.#expected.set(tabId, {
      tabId,
      logicalTabId,
      generation,
      expectedUrl,
      deadlineMs: nowMs + ttlMs,
    });
    return generation;
  }

  /**
   * Returns true if this navigation matches a recent extension-initiated update on this tab & logicalTabId.
   * Consumes the entry once matched; never suppresses navigations on other tabs.
   */
  public consumeIfEcho(
    tabId: number,
    observedUrl: string,
    logicalTabId?: string,
    nowMs: number = Date.now(),
  ): boolean {
    const entry = this.#expected.get(tabId);
    if (entry === undefined) return false;
    if (nowMs > entry.deadlineMs) {
      this.#expected.delete(tabId);
      return false;
    }
    if (logicalTabId !== undefined && entry.logicalTabId !== logicalTabId) {
      return false;
    }
    if (sameBoundDocumentUrl(observedUrl, entry.expectedUrl)) {
      this.#expected.delete(tabId);
      return true;
    }
    return false;
  }

  public clear(tabId: number): void {
    this.#expected.delete(tabId);
  }
}

/**
 * Strips known tracking query params while preserving all business params (e.g. ?id=, ?p=, ?v=, ?cid=).
 * Normalizes Bilibili `?p=1` as equivalent to omitted `p` so auto-replaceState doesn't cause false echoes.
 */
export function normalizeNavUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    const keepHash = u.hash.includes("/") || u.hash.startsWith("#!") ? u.hash : "";
    u.hash = "";
    const isBili = u.hostname === "bilibili.com" || u.hostname.endsWith(".bilibili.com");
    const kept: Array<[string, string]> = [];
    for (const [k, v] of u.searchParams.entries()) {
      const lower = k.toLowerCase();
      if (lower.startsWith("utm_") || TRACKING_PARAMS.has(lower)) continue;
      if (isBili && lower === "p" && v === "1") continue;
      kept.push([k, v]);
    }
    kept.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
    const params = new URLSearchParams(kept);
    const qs = params.toString();
    return `${u.origin}${u.pathname.replace(/\/+$/u, "")}${qs ? `?${qs}` : ""}${keepHash}`;
  } catch {
    return rawUrl;
  }
}

const KNOWN_SECTION_ANCHOR = /^#(?:reply\d*|comments?|top)$/iu;

/**
 * Canonical bound-document identity shared across live navigation, reload, MV3 recovery,
 * and `BlobSourceGuard`.
 *
 * Preserves:
 * - exact `origin` and exact `pathname` (including trailing slash),
 * - exact order of non-tracking query parameters (distinguishing `?id=public&id=private` vs reversed,
 *   and `?p=1&p=2` vs `?p=2&p=1`),
 * - all stateful, router, and unknown fragments (`#document=alpha`, `#/watch/2`, `#episode-1`).
 *
 * Strips only:
 * - known tracking query params (`utm_*`, `spm_id_from`, etc.),
 * - Bilibili `?p=1` ONLY when `p` appears exactly once,
 * - known in-page section anchors (`#reply`, `#reply123`, `#comment`, `#comments`, `#top`).
 */
export function canonicalBoundDocumentUrl(raw: string): string {
  try {
    const u = new URL(raw);
    const isBili = u.hostname === "bilibili.com" || u.hostname.endsWith(".bilibili.com");
    const nonTracking: Array<[string, string]> = [];
    let pCount = 0;
    for (const [k, v] of u.searchParams.entries()) {
      const lower = k.toLowerCase();
      if (lower.startsWith("utm_") || TRACKING_PARAMS.has(lower)) continue;
      if (lower === "p") pCount += 1;
      nonTracking.push([k, v]);
    }
    const kept =
      isBili && pCount === 1
        ? nonTracking.filter(([k, v]) => !(k.toLowerCase() === "p" && v === "1"))
        : nonTracking;
    const qs = new URLSearchParams(kept).toString();
    const keptHash = KNOWN_SECTION_ANCHOR.test(u.hash) ? "" : u.hash;
    return `${u.origin}${u.pathname}${qs ? `?${qs}` : ""}${keptHash}`;
  } catch {
    return raw;
  }
}

export function sameBoundDocumentUrl(a: string, b: string): boolean {
  return canonicalBoundDocumentUrl(a) === canonicalBoundDocumentUrl(b);
}

/**
 * Optional window-scoped local-only Chrome tabGroups grouping.
 * Single short retry on drag lock; failure is silently ignored so core sync never breaks.
 */
export async function maybeGroupLocalTab(tabId: number, groupTitle = "SyncAction"): Promise<void> {
  if (chrome.tabs?.group === undefined || chrome.tabGroups?.query === undefined) return;
  const attempt = async () => {
    const tab = await chrome.tabs.get(tabId);
    const existing = await chrome.tabGroups.query({
      title: groupTitle,
      ...(typeof tab.windowId === "number" ? { windowId: tab.windowId } : {}),
    });
    const targetGroupId = existing[0]?.id;
    const groupId =
      targetGroupId !== undefined
        ? await chrome.tabs.group({ tabIds: [tabId], groupId: targetGroupId })
        : await chrome.tabs.group({ tabIds: [tabId] });
    if (targetGroupId === undefined && chrome.tabGroups.update !== undefined) {
      await chrome.tabGroups.update(groupId, { title: groupTitle, color: "green" });
    }
  };
  try {
    await attempt();
  } catch {
    await new Promise((r) => setTimeout(r, 250));
    await attempt().catch(() => undefined);
  }
}
