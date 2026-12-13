import { useEffect, useRef, useState } from "preact/hooks";
import type { PlaybackGroupSnapshot, SlimCommand, SlimState } from "../shared/types.js";

const REACTIONS = ["😂", "😭", "🔥", "❤️", "👀"] as const;

function sendCommand(cmd: SlimCommand): Promise<SlimState> {
  return chrome.runtime.sendMessage(cmd);
}

function formatTime(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1_000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function originPatternFor(rawUrl: string | null | undefined): string | null {
  if (!rawUrl) return null;
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return `${u.origin}/*`;
  } catch {
    return null;
  }
}

async function queryActiveBrowserTab(): Promise<{ tabId?: number; url?: string }> {
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (tab?.id !== undefined && tab.url !== undefined) {
      return { tabId: tab.id, url: tab.url };
    }
  } catch {
    // Fallback to state snapshot
  }
  return {};
}

/**
 * Must be invoked directly inside a user click gesture in the Sidepanel
 * so Chrome permits optional host permission prompts.
 */
async function ensureHostPermissionInGesture(url: string | null | undefined): Promise<boolean> {
  const pattern = originPatternFor(url);
  if (pattern === null) return true;
  try {
    const has = await chrome.permissions.contains({ origins: [pattern] });
    if (has) return true;
    return await chrome.permissions.request({ origins: [pattern] });
  } catch {
    return false;
  }
}

export function App() {
  const [state, setState] = useState<SlimState | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [loginMode, setLoginMode] = useState<"key" | "password">("key");
  const [serverInput, setServerInput] = useState("");
  const [showServerEdit, setShowServerEdit] = useState(false);
  const [activationKey, setActivationKey] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [newRoomName, setNewRoomName] = useState("");
  const [danmakuInput, setDanmakuInput] = useState("");
  const [showRoomMenu, setShowRoomMenu] = useState(false);
  const [showAllPages, setShowAllPages] = useState(false);
  const [selectedGroupId, setSelectedGroupId] = useState<string | null>(null);
  const [confirmRemoveTabId, setConfirmRemoveTabId] = useState<string | null>(null);
  const [confirmHandoffKey, setConfirmHandoffKey] = useState<string | null>(null);

  const lastInstanceRef = useRef<string | null>(null);
  const retiredInstancesRef = useRef<Set<string>>(new Set());
  const lastRevRef = useRef(-1);
  const mountedRef = useRef(true);

  const applyState = (next: SlimState | null | undefined) => {
    if (!mountedRef.current || !next) return;
    if (retiredInstancesRef.current.has(next.storeInstanceId)) return;
    if (next.storeInstanceId !== lastInstanceRef.current) {
      if (lastInstanceRef.current !== null) {
        retiredInstancesRef.current.add(lastInstanceRef.current);
      }
      lastInstanceRef.current = next.storeInstanceId;
      lastRevRef.current = next.stateRevision;
    } else if (next.stateRevision < lastRevRef.current) {
      return;
    } else {
      lastRevRef.current = next.stateRevision;
    }
    setState(next);
    setServerInput((prev) => (prev === "" ? next.serverOrigin : prev));
  };

  useEffect(() => {
    mountedRef.current = true;
    let port: chrome.runtime.Port | null = null;
    let reconnectTimer: number | null = null;

    const connectPort = () => {
      if (!mountedRef.current) return;
      try {
        port = chrome.runtime.connect({ name: "slim-sidepanel" });
        port.onMessage.addListener((msg: { type?: string; state?: SlimState }) => {
          if (msg.type === "STATE" && msg.state !== undefined) {
            applyState(msg.state);
          }
        });
        port.onDisconnect.addListener(() => {
          port = null;
          if (mountedRef.current) {
            reconnectTimer = window.setTimeout(connectPort, 1_000);
          }
        });
      } catch {
        if (mountedRef.current) {
          reconnectTimer = window.setTimeout(connectPort, 1_000);
        }
      }
    };

    connectPort();
    void sendCommand({ type: "GET_STATE" })
      .then((s) => {
        applyState(s);
        if (mountedRef.current && s) {
          setServerInput(s.serverOrigin);
        }
      })
      .catch(() => {
        if (mountedRef.current) setLocalError("后台服务暂时未响应，请稍候重试");
      });

    return () => {
      mountedRef.current = false;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      try {
        port?.disconnect();
      } catch {
        // Already disconnected
      }
    };
  }, []);

  if (state === null) {
    return (
      <div class="shell">
        <p class="muted">{localError ?? "正在连接…"}</p>
      </div>
    );
  }

  const run = async (cmd: SlimCommand): Promise<SlimState | null> => {
    setLocalError(null);
    try {
      const next = await sendCommand(cmd);
      applyState(next);
      return next;
    } catch {
      if (mountedRef.current) setLocalError("操作未能送达后台，请重试");
      return null;
    }
  };

  // --- 1. Entry / Login ---
  if (state.session === null) {
    return (
      <div class="shell">
        <header class="topbar">
          <h1>加入亲友共看</h1>
          <button class="link-btn" type="button" onClick={() => setShowServerEdit((v) => !v)}>
            {showServerEdit ? "收起服务器" : "服务器"}
          </button>
        </header>

        {(localError || state.notice) && (
          <div class="notice" role="status" aria-live="polite">
            <span>{localError ?? state.notice?.text}</span>
            <button
              class="link-btn"
              type="button"
              onClick={() => {
                setLocalError(null);
                void run({ type: "CLEAR_NOTICE" });
              }}
            >
              关闭
            </button>
          </div>
        )}

        <section class="stage-card">
          {showServerEdit && (
            <div class="row">
              <input
                aria-label="服务器地址"
                value={serverInput}
                onInput={(e) => setServerInput((e.target as HTMLInputElement).value)}
                placeholder="https://syncaction.thomasthzh.top"
              />
              <button
                class="btn-secondary btn-sm"
                type="button"
                disabled={state.busy}
                onClick={() => {
                  void run({ type: "SET_SERVER", serverOrigin: serverInput });
                  setShowServerEdit(false);
                }}
              >
                保存
              </button>
            </div>
          )}

          <div class="seg-tabs" role="tablist" aria-label="登录方式">
            <button
              class={loginMode === "key" ? "seg active" : "seg"}
              type="button"
              role="tab"
              aria-selected={loginMode === "key"}
              onClick={() => setLoginMode("key")}
            >
              密钥进入
            </button>
            <button
              class={loginMode === "password" ? "seg active" : "seg"}
              type="button"
              role="tab"
              aria-selected={loginMode === "password"}
              onClick={() => setLoginMode("password")}
            >
              账号密码
            </button>
          </div>

          {loginMode === "key" ? (
            <form
              class="stack"
              onSubmit={async (e) => {
                e.preventDefault();
                const res = await run({
                  type: "LOGIN_KEY",
                  activationKey,
                  expectedServerOrigin: state.serverOrigin,
                });
                if (res?.session) setActivationKey("");
              }}
            >
              <input
                aria-label="7天亲友密钥"
                value={activationKey}
                onInput={(e) => setActivationKey((e.target as HTMLInputElement).value)}
                placeholder="粘贴 7 天亲友密钥"
                required
              />
              <button class="btn-primary" disabled={state.busy} type="submit">
                {state.busy ? "进入中…" : "继续"}
              </button>
            </form>
          ) : (
            <form
              class="stack"
              onSubmit={async (e) => {
                e.preventDefault();
                const res = await run({
                  type: "LOGIN_PASSWORD",
                  username,
                  password,
                  expectedServerOrigin: state.serverOrigin,
                });
                if (res?.session) setPassword("");
              }}
            >
              <input
                aria-label="用户名"
                value={username}
                onInput={(e) => setUsername((e.target as HTMLInputElement).value)}
                placeholder="用户名"
                required
              />
              <input
                aria-label="密码"
                type="password"
                value={password}
                onInput={(e) => setPassword((e.target as HTMLInputElement).value)}
                placeholder="密码"
                required
              />
              <button class="btn-primary" disabled={state.busy} type="submit">
                {state.busy ? "登录中…" : "登录"}
              </button>
            </form>
          )}
        </section>
      </div>
    );
  }

  // --- 2. Room Lobby ---
  if (state.activeRoomId === null) {
    return (
      <div class="shell">
        <header class="topbar">
          <div class="min-w-0">
            <h1 class="truncate">{state.session.account.displayName}</h1>
            <span class="sub">{state.connected ? "已连线" : "正在重连…"}</span>
          </div>
          <button
            class="link-btn"
            type="button"
            disabled={state.busy}
            onClick={() => void run({ type: "LOGOUT" })}
          >
            退出登录
          </button>
        </header>

        {(localError || state.notice) && (
          <div class="notice" role="status" aria-live="polite">
            <span>{localError ?? state.notice?.text}</span>
            <button
              class="link-btn"
              type="button"
              onClick={() => {
                setLocalError(null);
                void run({ type: "CLEAR_NOTICE" });
              }}
            >
              关闭
            </button>
          </div>
        )}

        <section class="stage-card">
          <div class="row space-between">
            <h2>房间</h2>
            <button
              class="link-btn"
              type="button"
              disabled={state.busy}
              onClick={() => void run({ type: "REFRESH_ROOMS" })}
            >
              刷新
            </button>
          </div>
          {state.rooms.length === 0 ? (
            <p class="muted">还没有房间，在下面新建一个马上开始。</p>
          ) : (
            <ul class="plain-list">
              {state.rooms.map((room, idx) => (
                <li key={room.id} class="item-row">
                  <span class="truncate">{room.name}</span>
                  <button
                    class={idx === 0 ? "btn-primary btn-sm" : "btn-secondary btn-sm"}
                    type="button"
                    disabled={state.busy}
                    onClick={() => void run({ type: "ENTER_ROOM", roomId: room.id })}
                  >
                    进入
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        <form
          class="row"
          onSubmit={(e) => {
            e.preventDefault();
            if (newRoomName.trim()) {
              void run({ type: "CREATE_ROOM", name: newRoomName });
              setNewRoomName("");
            }
          }}
        >
          <input
            aria-label="新建房间名称"
            value={newRoomName}
            onInput={(e) => setNewRoomName((e.target as HTMLInputElement).value)}
            placeholder="新建房间名称"
            required
          />
          <button
            class={state.rooms.length === 0 ? "btn-primary btn-sm" : "btn-secondary btn-sm"}
            disabled={state.busy}
            type="submit"
          >
            创建
          </button>
        </form>
      </div>
    );
  }

  // --- 3. Active Room: Single-Stage Watch Workspace ---
  const activeRoom = state.rooms.find((r) => r.id === state.activeRoomId);
  const myDeviceId = state.session.deviceId;
  const myUserId = state.session.account.id;
  const myGroup =
    state.mediaGroups.find((g) => g.members.some((m) => m.activeDeviceId === myDeviceId)) ?? null;
  const primaryGroup: PlaybackGroupSnapshot | null =
    myGroup ??
    state.mediaGroups.find((g) => g.playbackGroupId === selectedGroupId) ??
    state.mediaGroups[0] ??
    null;

  const isLeader = primaryGroup?.leaderDeviceId === myDeviceId;
  const isMember = myGroup !== null && myGroup.playbackGroupId === primaryGroup?.playbackGroupId;
  const leaderMember = primaryGroup?.members.find(
    (m) => m.activeDeviceId === primaryGroup.leaderDeviceId,
  );
  const watchingTab = primaryGroup?.target
    ? state.tabs.find((t) => t.id === primaryGroup.target!.logicalTabId)
    : undefined;

  // Honest "in sync" indicator: requires local page-runtime confirmation matching target+revision+mediaKey
  const expectedTargetKey =
    primaryGroup?.target !== null && primaryGroup?.target !== undefined
      ? `${primaryGroup.target.logicalTabId}|${primaryGroup.target.documentRevision.roomEpoch}|${primaryGroup.target.mediaKey}|${primaryGroup.target.documentRevision.tabUpdatedAtSeq}`
      : null;
  const isHonestlyInSync =
    state.connected &&
    !state.reconnecting &&
    isMember &&
    !isLeader &&
    leaderMember?.online === true &&
    state.notice?.kind !== "LEADER_OFFLINE" &&
    state.notice?.kind !== "UNPLAYABLE" &&
    expectedTargetKey !== null &&
    state.activeLogicalTabId === primaryGroup?.target?.logicalTabId &&
    state.localMediaSyncedTargetKey === expectedTargetKey &&
    !state.localPausedByUser &&
    !state.autoplayBlocked &&
    primaryGroup?.observed !== null;

  // Order shared pages strictly by state.order
  const tabMap = new Map<string, (typeof state.tabs)[number]>(state.tabs.map((t) => [t.id, t]));
  const orderedTabs = [
    ...state.order
      .map((id) => tabMap.get(id))
      .filter((t): t is NonNullable<typeof t> => t !== undefined),
    ...state.tabs.filter((t) => !state.order.includes(t.id)),
  ];
  const visibleTabs = showAllPages ? orderedTabs : orderedTabs.slice(0, 3);

  // Deduplicate room member count by userId
  const uniqueUserIds = new Set<string>([myUserId]);
  for (const p of state.peers) uniqueUserIds.add(p.userId);

  // Check if notice already owns the single primary CTA on screen
  const noticeHasPrimaryCta =
    !localError &&
    state.notice !== null &&
    (state.notice.kind === "LOCAL_PAUSED" || state.notice.kind === "BEHIND_OR_DIFFERENT_PART");

  const handleStartWatching = async () => {
    const pinnedRoomId = state.activeRoomId ?? undefined;
    const pinned = await queryActiveBrowserTab();
    if (pinned.tabId === undefined || !pinned.url) {
      setLocalError("请先切换到包含视频的网页标签");
      return;
    }
    const tabId = pinned.tabId;
    const targetUrl = pinned.url;
    const granted = await ensureHostPermissionInGesture(targetUrl);
    if (!granted) {
      setLocalError("需要授权访问该视频网站才能同步播放进度");
      return;
    }
    try {
      const current = await chrome.tabs.get(tabId);
      if (!current.url || current.url !== targetUrl) {
        setLocalError("授权期间标签页已切换，请重试");
        return;
      }
      await run({
        type: "START_WATCHING_ACTIVE_TAB",
        tabId,
        url: targetUrl,
        ...(pinnedRoomId ? { expectedRoomId: pinnedRoomId } : {}),
      });
    } catch {
      setLocalError("目标标签页已关闭，请重试");
    }
  };

  const handleJoinGroup = async (group: PlaybackGroupSnapshot) => {
    const targetTab = group.target ? tabMap.get(group.target.logicalTabId) : undefined;
    const granted = await ensureHostPermissionInGesture(targetTab?.url ?? null);
    if (!granted) {
      setLocalError("需要授权访问该视频网站才能加入一起看");
      return;
    }
    await run({
      type: "JOIN_PLAYBACK_GROUP",
      groupId: group.playbackGroupId,
      ...(group.target ? { expectedLogicalTabId: group.target.logicalTabId } : {}),
    });
  };

  const handleTogglePen = async () => {
    const pinnedRoomId = state.activeRoomId ?? undefined;
    const pinned = await queryActiveBrowserTab();
    if (pinned.tabId === undefined || !pinned.url) {
      setLocalError("请先切换到已共享的网页标签");
      return;
    }
    const tabId = pinned.tabId;
    const targetUrl = pinned.url;
    const granted = await ensureHostPermissionInGesture(targetUrl);
    if (!granted) {
      setLocalError("需要授权访问当前页面才能开启画笔");
      return;
    }
    try {
      const current = await chrome.tabs.get(tabId);
      if (!current.url || current.url !== targetUrl) {
        setLocalError("授权期间标签页已切换，请重试");
        return;
      }
      await run({
        type: "TOGGLE_PEN",
        tabId,
        url: targetUrl,
        ...(pinnedRoomId ? { expectedRoomId: pinnedRoomId } : {}),
      });
    } catch {
      setLocalError("目标标签页已关闭，请重试");
    }
  };

  const handleShareActiveTab = async () => {
    const pinnedRoomId = state.activeRoomId ?? undefined;
    const pinned = await queryActiveBrowserTab();
    if (pinned.tabId === undefined || !pinned.url) {
      setLocalError("请先切换到要分享的网页标签");
      return;
    }
    await run({
      type: "SHARE_ACTIVE_TAB",
      tabId: pinned.tabId,
      url: pinned.url,
      ...(pinnedRoomId ? { expectedRoomId: pinnedRoomId } : {}),
    });
  };

  // Eligible leader handoff candidates: online members of primaryGroup other than self
  const handoffCandidates = new Set<string>(
    (primaryGroup?.members ?? [])
      .filter((m) => m.online && m.activeDeviceId !== myDeviceId)
      .map((m) => m.activeDeviceId),
  );

  return (
    <div class="shell">
      <header class="topbar">
        <div class="row min-w-0">
          <button
            class="link-btn"
            type="button"
            aria-label="返回房间列表"
            onClick={() => void run({ type: "LEAVE_ROOM_VIEW" })}
          >
            ←
          </button>
          <h1 class="truncate">{activeRoom?.name ?? "放映室"}</h1>
        </div>
        <div class="row">
          <span class="sub">{uniqueUserIds.size} 人</span>
          <button
            class="link-btn"
            type="button"
            aria-label="房间选项"
            aria-expanded={showRoomMenu}
            onClick={() => setShowRoomMenu((v) => !v)}
          >
            ···
          </button>
        </div>
      </header>

      {showRoomMenu && (
        <div class="menu-strip">
          <button
            class="link-btn"
            type="button"
            onClick={() => void run({ type: "TOGGLE_LOCAL_TAB_GROUP" })}
          >
            {state.useLocalTabGroup ? "✓ 本地标签组归类" : "开启本地标签组归类"}
          </button>
          <button
            class="link-btn"
            type="button"
            onClick={() => void run({ type: "LEAVE_ROOM_VIEW" })}
          >
            切换房间
          </button>
        </div>
      )}

      {/* Single Prioritized Notice */}
      {(localError || state.notice) && (
        <div class="notice" role="status" aria-live="polite">
          <span>{localError ?? state.notice?.text}</span>
          {localError ? (
            <button class="link-btn" type="button" onClick={() => setLocalError(null)}>
              关闭
            </button>
          ) : state.notice?.kind === "LOCAL_PAUSED" ? (
            <button
              class="btn-primary btn-sm"
              type="button"
              disabled={state.busy}
              onClick={() => void run({ type: "RESUME_FOLLOW_SYNC" })}
            >
              回到进度
            </button>
          ) : state.notice?.kind === "BEHIND_OR_DIFFERENT_PART" ? (
            <button
              class="btn-primary btn-sm"
              type="button"
              disabled={state.busy}
              onClick={() =>
                void run({
                  type: "OPEN_SHARED_TAB",
                  logicalTabId:
                    state.notice!.kind === "BEHIND_OR_DIFFERENT_PART"
                      ? state.notice!.logicalTabId
                      : "",
                })
              }
            >
              去当前集
            </button>
          ) : state.notice?.kind === "AUTOPLAY_BLOCKED" && state.notice.logicalTabId ? (
            <button
              class="btn-secondary btn-sm"
              type="button"
              onClick={() =>
                void run({
                  type: "OPEN_SHARED_TAB",
                  logicalTabId:
                    state.notice!.kind === "AUTOPLAY_BLOCKED" ? state.notice!.logicalTabId! : "",
                })
              }
            >
              打开视频页
            </button>
          ) : state.notice?.kind === "ERROR" || state.notice?.kind === "UNPLAYABLE" ? (
            <button
              class="link-btn"
              type="button"
              onClick={() => void run({ type: "CLEAR_NOTICE" })}
            >
              关闭
            </button>
          ) : null}
        </div>
      )}

      {/* Primary Stage Card */}
      <section class="stage-card">
        <div class="row space-between">
          <span class="eyebrow">正在一起看</span>
          <span class="sub">
            {primaryGroup === null
              ? "等待开播"
              : !state.connected
                ? "连接中断…"
                : isLeader
                  ? "你在领播"
                  : isHonestlyInSync
                    ? `✓ 已跟上 ${leaderMember?.displayName ?? "领播"}`
                    : isMember && !state.localPausedByUser && !state.notice
                      ? "等待同步确认"
                      : `${leaderMember?.displayName ?? "好友"} 领播`}
          </span>
        </div>

        {/* Multiple groups selector when user hasn't joined any */}
        {!myGroup && state.mediaGroups.length > 1 && (
          <div class="row">
            {state.mediaGroups.map((g, idx) => (
              <button
                key={g.playbackGroupId}
                type="button"
                class={
                  primaryGroup?.playbackGroupId === g.playbackGroupId
                    ? "btn-secondary btn-sm active-chip"
                    : "btn-secondary btn-sm"
                }
                onClick={() => setSelectedGroupId(g.playbackGroupId)}
              >
                放映 {idx + 1} ({g.members.length}人)
              </button>
            ))}
          </div>
        )}

        {primaryGroup === null ? (
          <div class="stack">
            <div class="stage-title">
              {state.activeTabTitle ? state.activeTabTitle : "打开一个 B 站或视频网页"}
            </div>
            <button
              class={noticeHasPrimaryCta ? "btn-secondary" : "btn-primary"}
              type="button"
              disabled={state.busy}
              onClick={() => void handleStartWatching()}
            >
              {state.busy ? "准备中…" : "用当前视频开始一起看"}
            </button>
          </div>
        ) : (
          <div class="stack">
            <div class="stage-title">{watchingTab?.title ?? watchingTab?.url ?? "共享视频"}</div>
            {isLeader && <span class="sub">此标签页内的同站跳转会自动分享给房间</span>}
            <div class="meta-line">
              {primaryGroup.observed === null ? (
                <span>等待视频就绪…</span>
              ) : (
                <>
                  <span>
                    {!isLeader && !isHonestlyInSync ? "领播 · " : ""}
                    {primaryGroup.observed.paused ? "已暂停" : "播放中"}
                  </span>
                  <span class="mono">
                    {formatTime(primaryGroup.observed.positionMs)}
                    {primaryGroup.target && primaryGroup.target.durationMs > 0
                      ? ` / ${formatTime(primaryGroup.target.durationMs)}`
                      : ""}
                  </span>
                  <span class="mono">{primaryGroup.observed.playbackRate}×</span>
                </>
              )}
            </div>

            {!isMember ? (
              <button
                class={noticeHasPrimaryCta ? "btn-secondary" : "btn-primary"}
                type="button"
                disabled={state.busy}
                onClick={() => void handleJoinGroup(primaryGroup)}
              >
                加入一起看
              </button>
            ) : isLeader ? (
              <div class="row">
                <button
                  class="btn-secondary btn-sm"
                  type="button"
                  disabled={state.busy}
                  onClick={() =>
                    void run({
                      type: "CLOSE_PLAYBACK_GROUP",
                      groupId: primaryGroup.playbackGroupId,
                    })
                  }
                >
                  结束领播
                </button>
              </div>
            ) : (
              <div class="row space-between">
                <span class="sub">
                  {state.localPausedByUser ? "已本地暂停" : "暂停只影响你自己"}
                </span>
                <button
                  class="link-btn"
                  type="button"
                  disabled={state.busy}
                  onClick={() =>
                    void run({
                      type: "LEAVE_PLAYBACK_GROUP",
                      groupId: primaryGroup.playbackGroupId,
                    })
                  }
                >
                  自己看会儿
                </button>
              </div>
            )}
          </div>
        )}
      </section>

      {/* Compact Shared Pages List */}
      <section class="section-block">
        <div class="row space-between">
          <h2>共享页 ({orderedTabs.length})</h2>
          <button
            class="link-btn"
            type="button"
            disabled={state.busy}
            onClick={() => void handleShareActiveTab()}
          >
            + 分享当前页
          </button>
        </div>
        {orderedTabs.length === 0 ? (
          <p class="muted">点右上角把正在逛的网页带给大家。</p>
        ) : (
          <>
            <ul class="plain-list">
              {visibleTabs.map((tab) => {
                const isConfirming = confirmRemoveTabId === tab.id;
                return (
                  <li key={tab.id} class="item-row">
                    <button
                      class="page-link truncate"
                      type="button"
                      title={tab.url}
                      onClick={() => void run({ type: "OPEN_SHARED_TAB", logicalTabId: tab.id })}
                    >
                      {tab.title || tab.url}
                    </button>
                    {isConfirming ? (
                      <div class="row">
                        <button
                          class="link-btn"
                          type="button"
                          disabled={state.busy}
                          aria-label="确认仅从房间移除，不会关闭任何人的浏览器标签"
                          onClick={() => {
                            setConfirmRemoveTabId(null);
                            void run({ type: "CLOSE_SHARED_TAB", logicalTabId: tab.id });
                          }}
                        >
                          确认移除？旧版可能关闭关联页
                        </button>
                        <button
                          class="link-btn"
                          type="button"
                          onClick={() => setConfirmRemoveTabId(null)}
                        >
                          取消
                        </button>
                      </div>
                    ) : (
                      <button
                        class="link-btn"
                        type="button"
                        disabled={state.busy}
                        title="从房间移除；旧版客户端可能关闭关联标签页"
                        aria-label={`从房间移除 ${tab.title || tab.url}，旧版客户端可能关闭关联标签页`}
                        onClick={() => setConfirmRemoveTabId(tab.id)}
                      >
                        移除
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
            {orderedTabs.length > 3 && (
              <button class="link-btn" type="button" onClick={() => setShowAllPages((v) => !v)}>
                {showAllPages ? "收起" : `展开其余 ${orderedTabs.length - 3} 页`}
              </button>
            )}
          </>
        )}
      </section>

      {/* Members: Jump to Peer / Hand Off Leader */}
      {state.peers.length > 0 && (
        <section class="section-block">
          <h2>成员</h2>
          <ul class="plain-list">
            {state.peers.map((peer) => {
              const isPeerLeader = primaryGroup?.leaderDeviceId === peer.deviceId;
              const isMe = peer.deviceId === myDeviceId;
              const canHandoff = isLeader && !isMe && handoffCandidates.has(peer.deviceId);
              const handoffKey = `${primaryGroup?.playbackGroupId ?? ""}:${peer.deviceId}`;
              const isConfirmingHandoff = confirmHandoffKey === handoffKey;
              return (
                <li key={peer.deviceId} class="item-row">
                  <span class="truncate">
                    {peer.displayName}
                    {isPeerLeader ? " · 领播" : ""}
                  </span>
                  <div class="row">
                    {!isMe && peer.logicalTabId && (
                      <button
                        class="link-btn"
                        type="button"
                        onClick={() =>
                          void run({ type: "OPEN_SHARED_TAB", logicalTabId: peer.logicalTabId! })
                        }
                      >
                        去这页
                      </button>
                    )}
                    {canHandoff &&
                      primaryGroup &&
                      (isConfirmingHandoff ? (
                        <>
                          <button
                            class="link-btn"
                            type="button"
                            disabled={state.busy}
                            onClick={() => {
                              setConfirmHandoffKey(null);
                              void run({
                                type: "TRANSFER_LEADER",
                                groupId: primaryGroup.playbackGroupId,
                                targetUserId: peer.userId,
                                targetDeviceId: peer.deviceId,
                              });
                            }}
                          >
                            确认交棒？
                          </button>
                          <button
                            class="link-btn"
                            type="button"
                            onClick={() => setConfirmHandoffKey(null)}
                          >
                            取消
                          </button>
                        </>
                      ) : (
                        <button
                          class="link-btn"
                          type="button"
                          disabled={state.busy}
                          onClick={() => setConfirmHandoffKey(handoffKey)}
                        >
                          交棒
                        </button>
                      ))}
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {/* Quick Reactions + Danmaku + Pen */}
      <footer class="composer">
        <div class="row space-between">
          <div class="reactions">
            {REACTIONS.map((emoji) => (
              <button
                key={emoji}
                class="emoji-btn"
                type="button"
                aria-label={`发送快捷表情 ${emoji}`}
                onClick={() => void run({ type: "SEND_REACTION", emoji })}
              >
                {emoji}
              </button>
            ))}
          </div>
          <button
            class="btn-secondary btn-sm"
            type="button"
            title="在画面上临时圈画 (Alt+P)"
            onClick={() => void handleTogglePen()}
          >
            画笔
          </button>
        </div>

        <form
          class="row"
          onSubmit={(e) => {
            e.preventDefault();
            if (danmakuInput.trim()) {
              void run({ type: "SEND_DANMAKU", text: danmakuInput });
              setDanmakuInput("");
            }
          }}
        >
          <input
            aria-label="发送弹幕"
            value={danmakuInput}
            onInput={(e) => setDanmakuInput((e.target as HTMLInputElement).value)}
            placeholder="发弹幕 (Alt+T)"
            maxLength={120}
          />
          <button class="btn-secondary btn-sm" type="submit">
            发送
          </button>
        </form>
      </footer>
    </div>
  );
}
