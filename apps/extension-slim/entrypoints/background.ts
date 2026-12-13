import { defineBackground } from "wxt/utils/define-background";
import { BackgroundStore } from "../src/background/store.js";
import type { BgToPageMessage, PageToBgMessage, SlimCommand } from "../src/shared/types.js";

export default defineBackground(() => {
  const store = new BackgroundStore();
  void store.ensureReady().catch(() => undefined);

  if (chrome.sidePanel?.setPanelBehavior !== undefined) {
    void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => undefined);
  }

  const ports = new Set<chrome.runtime.Port>();
  store.subscribe((state) => {
    for (const port of ports) {
      try {
        port.postMessage({ type: "STATE", state });
      } catch {
        ports.delete(port);
      }
    }
  });

  chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== "slim-sidepanel") return;
    // Only trusted extension pages (no content-script tab sender) may subscribe to Sidepanel state.
    if (port.sender?.id !== chrome.runtime.id || port.sender.tab !== undefined) {
      port.disconnect();
      return;
    }
    ports.add(port);
    void store
      .ensureReady()
      .then(() => {
        try {
          port.postMessage({ type: "STATE", state: store.getState() });
        } catch {
          ports.delete(port);
        }
      })
      .catch(() => undefined);
    port.onDisconnect.addListener(() => ports.delete(port));
  });

  chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
    if (
      sender.id !== chrome.runtime.id ||
      typeof message !== "object" ||
      message === null ||
      !("type" in message) ||
      typeof (message as { type: unknown }).type !== "string"
    ) {
      return false;
    }

    const msgType = (message as { type: string }).type;
    // Content-script messages: ONLY accept `slim.*` from an explicitly bound tab, NEVER return SlimState.
    if (sender.tab !== undefined) {
      if (!msgType.startsWith("slim.")) {
        sendResponse({ ok: false });
        return false;
      }
      void store
        .handlePageMessage(sender.tab.id, message as PageToBgMessage)
        .then(() => sendResponse({ ok: true }))
        .catch(() => sendResponse({ ok: false }));
      return true;
    }

    // Privileged Sidepanel commands: ONLY from trusted extension pages without sender.tab.
    void store
      .dispatch(message as SlimCommand)
      .then(sendResponse)
      .catch(() => sendResponse(store.getState()));
    return true;
  });

  chrome.tabs.onActivated.addListener(() => {
    void store
      .ensureReady()
      .then(() => store.refreshActiveBrowserTab())
      .catch(() => undefined);
  });

  chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (changeInfo.url !== undefined) {
      void store
        .ensureReady()
        .then(() => {
          store.handleBrowserTabUrlChange(tabId, changeInfo.url!);
          return store.refreshActiveBrowserTab();
        })
        .catch(() => undefined);
    } else if (changeInfo.status === "complete") {
      void store
        .ensureReady()
        .then(async () => {
          await store.handleBrowserTabCompleted(tabId, tab.url);
          await store.refreshActiveBrowserTab();
        })
        .catch(() => undefined);
    }
  });

  // Local tab close NEVER broadcasts tab.close to the room — only unbinds locally after hydration.
  chrome.tabs.onRemoved.addListener((tabId) => {
    void store
      .ensureReady()
      .then(() => store.handleBrowserTabRemoved(tabId))
      .catch(() => undefined);
  });

  chrome.alarms?.onAlarm?.addListener((alarm) => {
    void store
      .ensureReady()
      .then(() => store.handleAlarm(alarm.name))
      .catch(() => undefined);
  });

  chrome.commands.onCommand.addListener((command) => {
    if (command !== "toggle-danmaku-input" && command !== "toggle-page-pen") return;
    const msg: BgToPageMessage =
      command === "toggle-danmaku-input"
        ? { type: "slim.danmaku.toggle-input" }
        : { type: "slim.pen.toggle" };
    void store
      .ensureReady()
      .then(() => chrome.tabs.query({ active: true, lastFocusedWindow: true }))
      .then(([tab]) => {
        if (tab?.id === undefined || !store.isBoundTab(tab.id)) return;
        return chrome.tabs.sendMessage(tab.id, msg);
      })
      .catch(() => undefined);
  });
});
