import type { LogicalTabSnapshot } from "@syncaction/protocol";
import type { PendingUserOp } from "../shared/types.js";
import { sameBoundDocumentUrl } from "./tabs.js";

export const SESSION_SNAPSHOT_KEY = "slim.v2.sessionSnapshot";
export const SESSION_SNAPSHOT_VERSION = 1;

/**
 * Local-only MV3 Service Worker recovery snapshot stored atomically in chrome.storage.session.
 * Server facts (mediaGroups, presence, pointer leases) are NEVER restored from cache —
 * they are always rehydrated fresh from the authoritative server on wake.
 */
export interface LocalSessionSnapshot {
  v: typeof SESSION_SNAPSHOT_VERSION;
  serverOrigin: string;
  userId: string;
  deviceId: string;
  activeRoomId: string | null;
  roomEpoch: number;
  serverSeq: number;
  hasConfirmedSnapshot: boolean;
  tabs: LogicalTabSnapshot[];
  order: string[];
  localTabToLogical: Record<string, string>;
  pendingOps: PendingUserOp[];
  useLocalTabGroup: boolean;
  localPausedByUser: boolean;
  leaderLogicalTabIds?: string[];
  localTabExpectedUrl?: Record<string, string>;
}

export interface BrowserTabCheck {
  id?: number | undefined;
  url?: string | undefined;
  pendingUrl?: string | undefined;
}

/**
 * Pure validation helper: prunes stale local tab bindings after MV3 SW wake.
 * - Drops closed browser tabs and closed room tabs.
 * - Drops tabs whose live URL diverged from the confirmed room tab URL during SW sleep
 *   (prevents hijacking a tab the user navigated to a private site).
 * - Never guesses bindings for unrelated private tabs.
 */
export function pruneStaleTabBindings(
  storedBindings: Record<string, string>,
  liveTabs: readonly BrowserTabCheck[],
  confirmedRoomTabs: readonly { id: string; url: string; closedAtSeq: number | null }[],
  leaderLogicalTabIds?: readonly string[],
  localTabExpectedUrl?: Record<string, string>,
): Map<number, string> {
  const liveById = new Map<number, { url: string; pendingUrl?: string }>();
  for (const t of liveTabs) {
    if (typeof t.id === "number" && typeof t.url === "string") {
      liveById.set(t.id, {
        url: t.url,
        ...(typeof t.pendingUrl === "string" ? { pendingUrl: t.pendingUrl } : {}),
      });
    }
  }
  const activeByLogicalId = new Map<
    string,
    { id: string; url: string; closedAtSeq: number | null }
  >();
  for (const tab of confirmedRoomTabs) {
    if (tab.closedAtSeq === null) {
      activeByLogicalId.set(tab.id, tab);
    }
  }
  const leaderSet = new Set(leaderLogicalTabIds ?? []);

  const valid = new Map<number, string>();
  for (const [rawTabId, logicalTabId] of Object.entries(storedBindings)) {
    const tabId = Number(rawTabId);
    if (!Number.isInteger(tabId)) continue;
    const live = liveById.get(tabId);
    const roomTab = activeByLogicalId.get(logicalTabId);
    if (live === undefined || roomTab === undefined) continue;
    const matchesRoom =
      sameBoundDocumentUrl(live.url, roomTab.url) ||
      (live.pendingUrl !== undefined && sameBoundDocumentUrl(live.pendingUrl, roomTab.url));
    if (!matchesRoom) {
      const checkUrl = live.pendingUrl ?? live.url;
      let sameOriginHttp = false;
      if (/^https?:\/\//iu.test(checkUrl)) {
        try {
          sameOriginHttp = new URL(checkUrl).origin === new URL(roomTab.url).origin;
        } catch {
          sameOriginHttp = false;
        }
      }
      const sameOriginLeader = sameOriginHttp && leaderSet.has(logicalTabId);
      const expectedUrl = localTabExpectedUrl?.[rawTabId];
      const stayedOnFollowerEpisode =
        sameOriginHttp &&
        expectedUrl !== undefined &&
        (sameBoundDocumentUrl(live.url, expectedUrl) ||
          (live.pendingUrl !== undefined && sameBoundDocumentUrl(live.pendingUrl, expectedUrl)));
      if (!sameOriginLeader && !stayedOnFollowerEpisode) continue;
    }
    valid.set(tabId, logicalTabId);
  }
  return valid;
}

export async function hardenExtensionStorageAccess(): Promise<void> {
  try {
    await chrome.storage?.session?.setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" });
  } catch {
    // Older browsers or non-extension test environments
  }
  try {
    await chrome.storage?.local?.setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" });
  } catch {
    // Older browsers or non-extension test environments
  }
}

export async function loadSessionSnapshot(expected: {
  serverOrigin: string;
  userId: string;
  deviceId: string;
}): Promise<LocalSessionSnapshot | null> {
  if (chrome.storage?.session === undefined) return null;
  const raw = await chrome.storage.session.get(SESSION_SNAPSHOT_KEY);
  const c = raw[SESSION_SNAPSHOT_KEY] as Partial<LocalSessionSnapshot> | null | undefined;
  if (
    c === null ||
    c === undefined ||
    typeof c !== "object" ||
    c.v !== SESSION_SNAPSHOT_VERSION ||
    c.serverOrigin !== expected.serverOrigin ||
    c.userId !== expected.userId ||
    c.deviceId !== expected.deviceId ||
    !Array.isArray(c.tabs) ||
    !Array.isArray(c.order) ||
    !Array.isArray(c.pendingOps) ||
    typeof c.localTabToLogical !== "object" ||
    c.localTabToLogical === null ||
    typeof c.roomEpoch !== "number" ||
    typeof c.serverSeq !== "number"
  ) {
    return null;
  }
  return c as LocalSessionSnapshot;
}

let writeQueue: Promise<void> = Promise.resolve();

/**
 * Serialized atomic write & clear queue so stale writes can never overwrite a clear.
 */
export function saveSessionSnapshot(snapshot: LocalSessionSnapshot): Promise<void> {
  if (chrome.storage?.session === undefined) return Promise.resolve();
  writeQueue = writeQueue.then(
    () => chrome.storage.session.set({ [SESSION_SNAPSHOT_KEY]: snapshot }),
    () => chrome.storage.session.set({ [SESSION_SNAPSHOT_KEY]: snapshot }),
  );
  return writeQueue;
}

export function clearSessionSnapshot(): Promise<void> {
  if (chrome.storage?.session === undefined) return Promise.resolve();
  writeQueue = writeQueue.then(
    () => chrome.storage.session.remove(SESSION_SNAPSHOT_KEY),
    () => chrome.storage.session.remove(SESSION_SNAPSHOT_KEY),
  );
  return writeQueue;
}
