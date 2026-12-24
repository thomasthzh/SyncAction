// @vitest-environment happy-dom

import { act } from "preact/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { announce } from "../src/ui-vnext/accessibility.js";
import { AccountSettingsDialog } from "../src/ui-vnext/components/account-settings-dialog.js";
import { ActionableStatus, errorLabel } from "../src/ui-vnext/components/actionable-status.js";
import { ActiveRoom } from "../src/ui-vnext/components/active-room.js";
import { AuthDialog } from "../src/ui-vnext/components/auth-dialog.js";
import { CreateRoomDialog } from "../src/ui-vnext/components/create-room-dialog.js";
import {
  useCommandFeedback,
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
  vi.useRealTimers();
  unmountPanel();
});

async function flushAnimationFrame(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve());
    });
  });
}

describe("ActionableStatus live region semantics", () => {
  it("renders role=alert and aria-atomic=true when errorCode is active", () => {
    const root = renderPanel(<ActionableStatus errorCode="NETWORK_ERROR" id="test-error" />);
    const banner = root.querySelector("#test-error");

    expect(banner?.getAttribute("role")).toBe("alert");
    expect(banner?.getAttribute("aria-atomic")).toBe("true");
    expect(banner?.textContent).toContain(errorLabel("NETWORK_ERROR"));
  });

  it("renders role=status and aria-atomic=true when only statusCode is active", () => {
    const root = renderPanel(<ActionableStatus statusCode="RECONNECTING" id="test-status" />);
    const banner = root.querySelector("#test-status");

    expect(banner?.getAttribute("role")).toBe("status");
    expect(banner?.getAttribute("aria-atomic")).toBe("true");
    expect(banner?.textContent).toContain("连接正在恢复");
  });

  it("prioritizes role=alert when both errorCode and statusCode are active", () => {
    const root = renderPanel(
      <ActionableStatus errorCode="ROOM_NOT_FOUND" statusCode="RECONNECTING" id="test-both" />,
    );
    const banner = root.querySelector("#test-both");

    expect(banner?.getAttribute("role")).toBe("alert");
    expect(banner?.getAttribute("aria-atomic")).toBe("true");
  });

  it("omits live region attributes when live=false", () => {
    const root = renderPanel(
      <ActionableStatus errorCode="NETWORK_ERROR" live={false} id="test-non-live" />,
    );
    const banner = root.querySelector("#test-non-live");

    expect(banner?.hasAttribute("role")).toBe(false);
    expect(banner?.hasAttribute("aria-atomic")).toBe(false);
  });
});

describe("dialog and room live regions", () => {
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

    await click(root.querySelector('button[type="submit"]')!);

    expect(root.querySelector('[role="alert"] [role="alert"]')).toBeNull();
    const alert = root.querySelector('#auth-error[role="alert"]');
    expect(alert?.getAttribute("aria-atomic")).toBe("true");
    expect(alert?.textContent).toContain("用户名必须为 3–32 位");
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

    const nameInput = root.querySelector<HTMLInputElement>('input[name="name"]')!;
    input(nameInput, "周末影院");
    await click(root.querySelector('button[type="submit"]')!);

    expect(root.querySelector('[role="alert"] [role="alert"]')).toBeNull();
    const alert = root.querySelector('#create-room-error[role="alert"]');
    expect(alert?.getAttribute("aria-atomic")).toBe("true");
    expect(alert?.textContent).toContain("最多创建 5 个房间");
  });

  it("exposes role=status on AccountSettingsDialog success banner", async () => {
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

    await click(root.querySelector('[data-form="profile"] button[type="submit"]')!);

    const successBanner = root.querySelector(".inline-status--success");
    expect(successBanner?.getAttribute("role")).toBe("status");
    expect(successBanner?.textContent).toContain("账户名称已保存");
  });

  it("exposes role=status on ActiveRoom media notice", () => {
    const fixture = createVisualStore("room");
    const store = new TestUiStore();
    const room = fixture.room.value;
    store.update({
      shell: fixture.shell.value,
      discovery: fixture.discovery.value,
      collaboration: fixture.collaboration.value,
      pageAccess: fixture.pageAccess.value,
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

    const mediaNotice = root.querySelector("p.media-notice");
    expect(mediaNotice?.getAttribute("role")).toBe("status");
    expect(mediaNotice?.textContent).toContain("自动播放");
  });
});

describe("announce live region routing", () => {
  it("routes polite messages to #syncaction-live-status and assertive messages to #syncaction-live-error", async () => {
    const root = renderPanel(
      <div>
        <div id="syncaction-live-status" aria-live="polite" aria-atomic="true" />
        <div id="syncaction-live-error" aria-live="assertive" aria-atomic="true" />
      </div>,
    );
    const statusRegion = root.querySelector("#syncaction-live-status")!;
    const errorRegion = root.querySelector("#syncaction-live-error")!;

    announce("房间列表已更新");
    await flushAnimationFrame();
    expect(statusRegion.textContent).toBe("房间列表已更新");
    expect(errorRegion.textContent).toBe("");

    announce("网络连接失败，请稍后重试", "assertive");
    await flushAnimationFrame();
    expect(errorRegion.textContent).toBe("网络连接失败，请稍后重试");
    expect(statusRegion.textContent).toBe("房间列表已更新");

    // Repeated identical assertive message clears synchronously and re-populates on the next frame
    announce("网络连接失败，请稍后重试", "assertive");
    expect(errorRegion.textContent).toBe("");
    await flushAnimationFrame();
    expect(errorRegion.textContent).toBe("网络连接失败，请稍后重试");
  });
});

describe("useCommandFeedback error announcement routing", () => {
  function FeedbackHarness({
    action,
    options,
  }: {
    action: () => Promise<UiCommandResult>;
    options?: RunCommandOptions;
  }) {
    const feedback = useCommandFeedback();
    return (
      <div>
        <div id="syncaction-live-status" aria-live="polite" aria-atomic="true" />
        <div id="syncaction-live-error" aria-live="assertive" aria-atomic="true" />
        <button
          type="button"
          onClick={() => void feedback.run("test", action, "操作成功", options)}
        >
          执行
        </button>
        <span data-error-code>{feedback.errorCode ?? ""}</span>
      </div>
    );
  }

  it("does not double-announce errors by default when paired with ActionableStatus", async () => {
    const root = renderPanel(<FeedbackHarness action={async () => failure("ROOM_NOT_FOUND")} />);

    await click(root.querySelector("button")!);
    await flushAnimationFrame();

    expect(root.querySelector("[data-error-code]")?.textContent).toBe("ROOM_NOT_FOUND");
    expect(root.querySelector("#syncaction-live-error")?.textContent).toBe("");
  });

  it("assertively announces command failures when announceError is enabled", async () => {
    const root = renderPanel(
      <FeedbackHarness
        action={async () => failure("ROOM_NOT_FOUND")}
        options={{ announceError: true }}
      />,
    );

    await click(root.querySelector("button")!);
    await flushAnimationFrame();

    expect(root.querySelector("[data-error-code]")?.textContent).toBe("ROOM_NOT_FOUND");
    expect(root.querySelector("#syncaction-live-error")?.textContent).toBe(
      errorLabel("ROOM_NOT_FOUND"),
    );
  });

  it("assertively announces NETWORK_ERROR on thrown exceptions when announceError is enabled", async () => {
    const root = renderPanel(
      <FeedbackHarness
        action={async () => {
          throw new Error("socket closed");
        }}
        options={{ announceError: true }}
      />,
    );

    await click(root.querySelector("button")!);
    await flushAnimationFrame();

    expect(root.querySelector("[data-error-code]")?.textContent).toBe("NETWORK_ERROR");
    expect(root.querySelector("#syncaction-live-error")?.textContent).toBe(
      errorLabel("NETWORK_ERROR"),
    );
  });
});
