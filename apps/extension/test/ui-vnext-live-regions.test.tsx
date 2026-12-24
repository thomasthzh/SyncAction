// @vitest-environment happy-dom

import { useState } from "preact/hooks";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { announce, resetAnnouncements } from "../src/ui-vnext/accessibility.js";
import { AccountSettingsDialog } from "../src/ui-vnext/components/account-settings-dialog.js";
import { ActionableStatus, errorLabel } from "../src/ui-vnext/components/actionable-status.js";
import { ActiveRoom } from "../src/ui-vnext/components/active-room.js";
import { AuthDialog } from "../src/ui-vnext/components/auth-dialog.js";
import { CreateRoomDialog } from "../src/ui-vnext/components/create-room-dialog.js";
import {
  useCommandFeedback,
  type CommandFeedbackOptions,
  type RunCommandOptions,
} from "../src/ui-vnext/use-command-feedback.js";
import type { UiCommandResult } from "../src/ui/ui-protocol.js";
import { createVisualStore, FIXTURE_NOW_MS } from "../visual/fixture-store.js";
import {
  TestUiStore,
  click,
  failure,
  input,
  renderPanel,
  success,
  unmountPanel,
} from "./ui-vnext-test-harness.js";

afterEach(() => {
  resetAnnouncements();
  vi.useRealTimers();
  unmountPanel();
});

async function advanceTimers(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe("ActionableStatus pre-mounted fixed-role live regions", () => {
  it("pre-mounts a fixed role=alert container before errorCode is set and updates it in place", async () => {
    function Harness() {
      const [errorCode, setErrorCode] = useState<string | null>(null);
      return (
        <div>
          <button type="button" onClick={() => setErrorCode("NETWORK_ERROR")}>
            触发错误
          </button>
          <ActionableStatus errorCode={errorCode} id="test-error" />
        </div>
      );
    }

    const root = renderPanel(<Harness />);
    expect(root.querySelector("#test-error")).toBeNull();
    const alertRegion = root.querySelector('[role="alert"]');
    expect(alertRegion).not.toBeNull();
    expect(alertRegion?.getAttribute("aria-atomic")).toBe("true");
    expect(alertRegion?.textContent).toBe("");
    expect(root.querySelector('[role="status"]')).toBeNull();

    await click(root.querySelector("button")!);

    const banner = root.querySelector("#test-error");
    expect(banner?.textContent).toContain(errorLabel("NETWORK_ERROR"));
    expect(banner?.hasAttribute("role")).toBe(false);
    expect(root.querySelector('[role="alert"]')).toBe(alertRegion);
    expect(alertRegion?.textContent).toBe(errorLabel("NETWORK_ERROR"));
  });

  it("pre-mounts a fixed role=status container before statusCode is set and updates it in place", async () => {
    function Harness() {
      const [statusCode, setStatusCode] = useState<string | null>(null);
      return (
        <div>
          <button type="button" onClick={() => setStatusCode("RECONNECTING")}>
            触发状态
          </button>
          <ActionableStatus statusCode={statusCode} id="test-status" />
        </div>
      );
    }

    const root = renderPanel(<Harness />);
    expect(root.querySelector("#test-status")).toBeNull();
    const statusRegion = root.querySelector('[role="status"]');
    expect(statusRegion).not.toBeNull();
    expect(statusRegion?.getAttribute("aria-atomic")).toBe("true");
    expect(statusRegion?.textContent).toBe("");
    expect(root.querySelector('[role="alert"]')).toBeNull();

    await click(root.querySelector("button")!);

    expect(root.querySelector("#test-status")?.textContent).toContain("连接正在恢复");
    expect(root.querySelector('[role="status"]')).toBe(statusRegion);
    expect(statusRegion?.textContent).toContain("连接正在恢复");
  });

  it("keeps separate fixed role=alert and role=status nodes without switching roles when both props are used", async () => {
    function Harness() {
      const [errorCode, setErrorCode] = useState<string | null>(null);
      const [statusCode] = useState<string | null>("RECONNECTING");
      return (
        <div>
          <button type="button" onClick={() => setErrorCode("ROOM_NOT_FOUND")}>
            切换错误
          </button>
          <ActionableStatus errorCode={errorCode} statusCode={statusCode} id="test-both" />
        </div>
      );
    }

    const root = renderPanel(<Harness />);
    const alertRegion = root.querySelector('[role="alert"]');
    const statusRegion = root.querySelector('[role="status"]');
    expect(alertRegion).not.toBeNull();
    expect(statusRegion).not.toBeNull();
    expect(alertRegion?.textContent).toBe("");
    expect(statusRegion?.textContent).toContain("连接正在恢复");

    await click(root.querySelector("button")!);

    // Same DOM nodes, fixed roles, error prioritized while status clears
    expect(root.querySelector('[role="alert"]')).toBe(alertRegion);
    expect(root.querySelector('[role="status"]')).toBe(statusRegion);
    expect(alertRegion?.textContent).toBe(errorLabel("ROOM_NOT_FOUND"));
    expect(statusRegion?.textContent).toBe("");
  });

  it("omits all live region containers when live=false", () => {
    const root = renderPanel(
      <ActionableStatus
        errorCode="NETWORK_ERROR"
        statusCode="RECONNECTING"
        live={false}
        id="test-non-live"
      />,
    );
    const banner = root.querySelector("#test-non-live");

    expect(banner?.textContent).toContain(errorLabel("NETWORK_ERROR"));
    expect(banner?.hasAttribute("role")).toBe(false);
    expect(root.querySelector('[role="alert"]')).toBeNull();
    expect(root.querySelector('[role="status"]')).toBeNull();
  });
});

describe("dialog and room pre-mounted live regions", () => {
  it("does not nest role=alert in AuthDialog while preserving feedback focus target", async () => {
    const root = renderPanel(
      <AuthDialog
        mode="LOGIN"
        selectedProfileId="syncaction-production"
        serverHost="demo.syncaction.example"
        serverConnected
        activationSupported={false}
        keyLoginSupported={false}
        onModeChange={() => undefined}
        onOpenServerProfiles={() => undefined}
        onSubmit={async () => failure("INVALID_CREDENTIALS")}
        onClose={() => undefined}
      />,
    );

    const feedback = root.querySelector(".dialog-feedback");
    expect(feedback?.hasAttribute("role")).toBe(false);
    expect(feedback?.getAttribute("tabindex")).toBe("-1");
    const preMountedAlert = feedback?.querySelector('[role="alert"]');
    expect(preMountedAlert).not.toBeNull();
    expect(preMountedAlert?.textContent).toBe("");

    await click(root.querySelector('button[type="submit"]')!);

    expect(root.querySelector('[role="alert"] [role="alert"]')).toBeNull();
    expect(root.querySelector("#auth-error")?.textContent).toContain("用户名必须为 3–32 位");
    expect(feedback?.querySelector('[role="alert"]')).toBe(preMountedAlert);
    expect(preMountedAlert?.textContent).toContain("用户名必须为 3–32 位");
  });

  it("does not nest role=alert in CreateRoomDialog while preserving feedback focus target", async () => {
    const root = renderPanel(
      <CreateRoomDialog
        onSubmit={async () => failure("ROOM_CAPACITY_REACHED")}
        onClose={() => undefined}
      />,
    );

    const feedback = root.querySelector(".dialog-feedback");
    expect(feedback?.hasAttribute("role")).toBe(false);
    expect(feedback?.getAttribute("tabindex")).toBe("-1");
    const preMountedAlert = feedback?.querySelector('[role="alert"]');
    expect(preMountedAlert).not.toBeNull();

    const nameInput = root.querySelector<HTMLInputElement>('input[name="name"]')!;
    input(nameInput, "周末影院");
    await click(root.querySelector('button[type="submit"]')!);

    expect(root.querySelector('[role="alert"] [role="alert"]')).toBeNull();
    expect(root.querySelector("#create-room-error")?.textContent).toContain("最多创建 5 个房间");
    expect(feedback?.querySelector('[role="alert"]')).toBe(preMountedAlert);
    expect(preMountedAlert?.textContent).toContain("最多创建 5 个房间");
  });

  it("pre-mounts role=status in AccountSettingsDialog and populates it on save", async () => {
    const store = new TestUiStore();
    store.responder = async () => success();
    const root = renderPanel(
      <AccountSettingsDialog
        store={store}
        account={{
          id: "018f8f8e-4b5c-7d6e-8f90-123456789a01",
          username: "ming",
          displayName: "小明",
          status: "ACTIVE",
          passwordResetRequired: false,
          createdAt: "2026-01-01T00:00:00.000Z",
        }}
        onClose={() => undefined}
      />,
    );

    expect(root.querySelector(".inline-status--success")).toBeNull();
    const statusRegion = root.querySelector('[role="status"]');
    expect(statusRegion).not.toBeNull();
    expect(statusRegion?.textContent).toBe("");

    await click(root.querySelector('[data-form="profile"] button[type="submit"]')!);

    expect(root.querySelector(".inline-status--success")?.textContent).toContain("账户名称已保存");
    expect(root.querySelector('[role="status"]')).toBe(statusRegion);
    expect(statusRegion?.textContent).toContain("账户名称已保存");
  });

  it("pre-mounts role=status for ActiveRoom media notice and updates when notice appears", () => {
    const fixture = createVisualStore("room");
    const store = new TestUiStore();
    const room = fixture.room.value;
    store.update({
      shell: fixture.shell.value,
      discovery: fixture.discovery.value,
      collaboration: fixture.collaboration.value,
      pageAccess: fixture.pageAccess.value,
      room,
    });

    const root = renderPanel(
      <ActiveRoom
        store={store}
        serverHost="demo.syncaction.example"
        now={() => FIXTURE_NOW_MS}
        onOpenInvite={() => undefined}
        onOpenRoomLifecycle={() => undefined}
        onOpenServerProfiles={() => undefined}
        onRequestPagePermission={async () => ({
          granted: false,
          errorCode: "PAGE_PERMISSION_DENIED",
        })}
      />,
    );

    const mediaLiveRegion = root.querySelector('[data-media-notice-live][role="status"]');
    expect(mediaLiveRegion).not.toBeNull();
    expect(mediaLiveRegion?.textContent).toBe("");
    expect(root.querySelector("p.media-notice")).toBeNull();

    act(() => {
      store.update({
        room: {
          ...room,
          runtime:
            room.runtime === null
              ? null
              : {
                  ...room.runtime,
                  media:
                    room.runtime.media === null
                      ? null
                      : {
                          ...room.runtime.media,
                          state: "DEGRADED",
                          errorCode: "AUTOPLAY_BLOCKED",
                        },
                },
        },
      });
    });

    expect(root.querySelector("p.media-notice")?.textContent).toContain("自动播放");
    expect(root.querySelector('[data-media-notice-live][role="status"]')).toBe(mediaLiveRegion);
    expect(mediaLiveRegion?.textContent).toContain("自动播放");
  });
});

describe("announce live region routing, queueing, and lifecycle", () => {
  it("routes polite messages to #syncaction-live-status and assertive messages to #syncaction-live-error", async () => {
    vi.useFakeTimers();
    const root = renderPanel(
      <div>
        <div id="syncaction-live-status" aria-live="polite" aria-atomic="true" />
        <div id="syncaction-live-error" aria-live="assertive" aria-atomic="true" />
      </div>,
    );
    const statusRegion = root.querySelector("#syncaction-live-status")!;
    const errorRegion = root.querySelector("#syncaction-live-error")!;

    announce("房间列表已更新");
    await advanceTimers(50);
    expect(statusRegion.textContent).toBe("房间列表已更新");
    expect(errorRegion.textContent).toBe("");

    announce("网络连接失败，请稍后重试", "assertive");
    await advanceTimers(50);
    expect(errorRegion.textContent).toBe("网络连接失败，请稍后重试");
    expect(statusRegion.textContent).toBe("房间列表已更新");

    // Repeated identical assertive message clears synchronously and re-populates after delay
    announce("网络连接失败，请稍后重试", "assertive");
    expect(errorRegion.textContent).toBe("");
    await advanceTimers(50);
    expect(errorRegion.textContent).toBe("网络连接失败，请稍后重试");
  });

  it("queues distinct assertive errors called in the same tick without dropping the first", async () => {
    vi.useFakeTimers();
    const root = renderPanel(
      <div>
        <div id="syncaction-live-error" aria-live="assertive" aria-atomic="true" />
      </div>,
    );
    const errorRegion = root.querySelector("#syncaction-live-error")!;

    announce("保存失败", "assertive");
    announce("网络连接已断开", "assertive");

    await advanceTimers(50);
    expect(errorRegion.textContent).toBe("保存失败");

    // After inter-message gap + clear delay, second error is delivered
    await advanceTimers(120);
    expect(errorRegion.textContent).toBe("");
    await advanceTimers(50);
    expect(errorRegion.textContent).toBe("网络连接已断开");
  });

  it("replaces pending polite progress announcements in the same tick", async () => {
    vi.useFakeTimers();
    const root = renderPanel(
      <div>
        <div id="syncaction-live-status" aria-live="polite" aria-atomic="true" />
      </div>,
    );
    const statusRegion = root.querySelector("#syncaction-live-status")!;

    announce("正在分享当前页面…");
    announce("正在确认房间页面…");

    await advanceTimers(50);
    expect(statusRegion.textContent).toBe("正在确认房间页面…");
  });

  it("re-queries the live region node if remounted before timer flushes", async () => {
    vi.useFakeTimers();
    const root = renderPanel(
      <div>
        <div id="syncaction-live-error" aria-live="assertive" aria-atomic="true" />
      </div>,
    );

    announce("连接已断开", "assertive");

    // Simulate DOM remount of the live region before the timer fires
    const oldNode = root.querySelector("#syncaction-live-error")!;
    const newNode = document.createElement("div");
    newNode.id = "syncaction-live-error";
    newNode.setAttribute("aria-live", "assertive");
    newNode.setAttribute("aria-atomic", "true");
    oldNode.replaceWith(newNode);

    await advanceTimers(50);
    expect(oldNode.textContent).toBe("");
    expect(newNode.textContent).toBe("连接已断开");
  });

  it("cancels pending announcements on resetAnnouncements()", async () => {
    vi.useFakeTimers();
    const root = renderPanel(
      <div>
        <div id="syncaction-live-error" aria-live="assertive" aria-atomic="true" />
      </div>,
    );
    const errorRegion = root.querySelector("#syncaction-live-error")!;

    announce("旧页面错误", "assertive");
    resetAnnouncements();

    await advanceTimers(200);
    expect(errorRegion.textContent).toBe("");
  });
});

describe("useCommandFeedback error announcement routing", () => {
  function FeedbackHarness({
    action,
    feedbackOptions,
    runOptions,
  }: {
    action: () => Promise<UiCommandResult>;
    feedbackOptions?: CommandFeedbackOptions;
    runOptions?: RunCommandOptions;
  }) {
    const feedback = useCommandFeedback(feedbackOptions);
    return (
      <div>
        <div id="syncaction-live-status" aria-live="polite" aria-atomic="true" />
        <div id="syncaction-live-error" aria-live="assertive" aria-atomic="true" />
        <button
          type="button"
          onClick={() => void feedback.run("test", action, "操作成功", runOptions)}
        >
          执行
        </button>
        <ActionableStatus errorCode={feedback.errorCode} live={feedback.inlineLive} />
        <span data-error-code>{feedback.errorCode ?? ""}</span>
      </div>
    );
  }

  it("defaults to inline mode so errors are announced once via ActionableStatus and not duplicated globally", async () => {
    vi.useFakeTimers();
    const root = renderPanel(<FeedbackHarness action={async () => failure("ROOM_NOT_FOUND")} />);

    await click(root.querySelector("button")!);
    await advanceTimers(100);

    expect(root.querySelector("[data-error-code]")?.textContent).toBe("ROOM_NOT_FOUND");
    expect(root.querySelector('[role="alert"]')?.textContent).toBe(errorLabel("ROOM_NOT_FOUND"));
    expect(root.querySelector("#syncaction-live-error")?.textContent).toBe("");
  });

  it("supports mutually exclusive global mode: announces globally and sets inlineLive=false", async () => {
    vi.useFakeTimers();
    const root = renderPanel(
      <FeedbackHarness
        action={async () => failure("ROOM_NOT_FOUND")}
        feedbackOptions={{ errorAnnouncement: "global" }}
      />,
    );

    await click(root.querySelector("button")!);
    await advanceTimers(50);

    expect(root.querySelector("[data-error-code]")?.textContent).toBe("ROOM_NOT_FOUND");
    expect(root.querySelector('[role="alert"]')).toBeNull();
    expect(root.querySelector("#syncaction-live-error")?.textContent).toBe(
      errorLabel("ROOM_NOT_FOUND"),
    );
  });

  it("assertively announces NETWORK_ERROR on thrown exceptions when global mode or announceError is enabled", async () => {
    vi.useFakeTimers();
    const root = renderPanel(
      <FeedbackHarness
        action={async () => {
          throw new Error("socket closed");
        }}
        runOptions={{ announceError: true }}
      />,
    );

    await click(root.querySelector("button")!);
    await advanceTimers(50);

    expect(root.querySelector("[data-error-code]")?.textContent).toBe("NETWORK_ERROR");
    expect(root.querySelector("#syncaction-live-error")?.textContent).toBe(
      errorLabel("NETWORK_ERROR"),
    );
  });
});
