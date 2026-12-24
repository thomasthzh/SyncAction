import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AdminApiError } from "../public/api.js";
import type { createAdminApi } from "../public/api.js";
import { createConsoleApp } from "../public/app.js";

const publicOrigin = "https://admin.syncaction.example.com";
const publicDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "../public");
const activeUserA = {
  id: "user-active-a",
  username: "active-alpha",
  displayName: "活跃账号甲",
  status: "ACTIVE" as const,
  passwordResetRequired: false,
  createdAt: "2026-07-27T01:00:00.000Z",
  updatedAt: "2026-07-27T01:00:00.000Z",
};
const activeUserB = {
  ...activeUserA,
  id: "user-active-b",
  username: "active-beta",
  displayName: "活跃账号乙",
};
const pendingUserA = {
  ...activeUserA,
  id: "user-pending-a",
  username: "pending-alpha",
  displayName: "待审批账号甲",
  status: "PENDING" as const,
};
const pendingUserB = {
  ...pendingUserA,
  id: "user-pending-b",
  username: "pending-beta",
  displayName: "待审批账号乙",
};
const activeRoom = {
  roomId: "room-active",
  name: "管理员协作房间",
  ownerUserId: activeUserA.id,
  ownerUsername: activeUserA.username,
  memberCount: 2,
  openTabCount: 8,
  roomEpoch: 0,
  serverSeq: 22,
  lifecycle: "ACTIVE" as const,
  quotaClass: "EXEMPT" as const,
};
const roomMembers = [
  {
    userId: activeUserA.id,
    username: activeUserA.username,
    displayName: activeUserA.displayName,
    status: "ACTIVE" as const,
    role: "OWNER" as const,
    createdAt: "2026-07-27T01:00:00.000Z",
  },
  {
    userId: activeUserB.id,
    username: activeUserB.username,
    displayName: activeUserB.displayName,
    status: "ACTIVE" as const,
    role: "MEMBER" as const,
    createdAt: "2026-07-27T02:00:00.000Z",
  },
];

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("administrator authoritative refresh", () => {
  it("serializes post-success refreshes without allowing detail reads or a second mutation to abort them", async () => {
    const firstRefresh = deferred<{ users: (typeof pendingUserA)[] }>();
    let userReadCount = 0;
    let firstRefreshSignal: AbortSignal | undefined;
    const listUsers = vi.fn(async (_filters: unknown, signal?: AbortSignal) => {
      if ((_filters as { status?: string }).status === "PENDING")
        return { users: [pendingUserA, pendingUserB] };
      userReadCount += 1;
      if (userReadCount === 2) {
        firstRefreshSignal = signal;
        return firstRefresh.promise;
      }
      return { users: [pendingUserA, pendingUserB] };
    });
    const approveUser = vi.fn(async () => undefined);
    const api = createApi({
      listUsers,
      approveUser,
      listRooms: vi.fn(async () => ({ rooms: [activeRoom] })),
      listRoomMembers: vi.fn(async () => ({ members: roomMembers })),
    });
    const mounted = await mountConsole(api);

    click(mounted.window, queryButton(mounted.root, `approve-user`, "user-pending-a"));
    await flushTasks();
    expect(firstRefreshSignal?.aborted).toBe(false);

    click(mounted.window, queryButton(mounted.root, "open-room", "room-active"));
    await flushTasks();
    expect(firstRefreshSignal?.aborted).toBe(false);

    click(mounted.window, queryButton(mounted.root, `approve-user`, "user-pending-b"));
    await flushTasks();
    expect(firstRefreshSignal?.aborted).toBe(false);
    expect(userReadCount).toBe(2);

    firstRefresh.resolve({ users: [pendingUserB] });
    await flushTasks();
    await flushTasks();
    expect(userReadCount).toBe(3);
  });

  it("keeps write success distinct when the authoritative refresh fails", async () => {
    let userReadCount = 0;
    const listUsers = vi.fn(async (filters: { status?: string }) => {
      if (filters.status === "PENDING") return { users: [pendingUserA] };
      userReadCount += 1;
      if (userReadCount === 2) {
        throw new AdminApiError("ADMIN_RESPONSE_INVALID", 502, "refresh-request");
      }
      return { users: [pendingUserA] };
    });
    const approveUser = vi.fn(async () => undefined);
    const api = createApi({ listUsers, approveUser });
    const mounted = await mountConsole(api);

    click(mounted.window, queryButton(mounted.root, "approve-user", pendingUserA.id));
    await flushTasks();
    await flushTasks();

    expect(approveUser).toHaveBeenCalledTimes(1);
    expect(mounted.root.querySelector('[data-region="mutation-notice"]')?.textContent).toContain(
      "账号已批准",
    );
    expect(mounted.root.querySelector('[data-region="refresh-warning"]')?.textContent).toContain(
      "操作已完成",
    );
    expect(
      mounted.root.querySelector('[data-region="refresh-warning"]')?.getAttribute("role"),
    ).toBe("status");
    expect(mounted.root.querySelector('[data-region="mutation-error"]')).toBeNull();
    expect(
      mounted.root.querySelector(`[data-action="approve-user"][data-user-id="${pendingUserA.id}"]`),
    ).toBeNull();
  });
});

describe("administrator resource locks and identity binding", () => {
  it("resolves binding only from loaded ACTIVE users and holds one global lock until completion", async () => {
    const binding = deferred<unknown>();
    let linked = false;
    const bindLinkedUser = vi.fn(async () => {
      await binding.promise;
      linked = true;
      return { administratorId: "admin-1", linkedUserId: activeUserA.id };
    });
    const api = createApi({
      me: vi.fn(async () => principal(linked ? activeUserA.id : null)),
      listUsers: vi.fn(async () => ({
        users: [activeUserA, activeUserB, pendingUserA],
      })),
      bindLinkedUser,
    });
    const mounted = await mountConsole(api);

    let form = mounted.root.querySelector(
      '[data-form="prepare-linked-user"]',
    ) as HTMLFormElement | null;
    let select = form?.querySelector('select[name="linkedUserId"]') as HTMLSelectElement | null;
    expect(select).not.toBeNull();
    expect([...select!.options].map((option) => option.value)).toEqual([
      "",
      activeUserA.id,
      activeUserB.id,
    ]);

    const forged = mounted.window.document.createElement("option");
    forged.value = pendingUserA.id;
    forged.textContent = pendingUserA.username;
    select?.append(forged as unknown as Node);
    if (select !== null) {
      select.value = pendingUserA.id;
    }
    submit(mounted.window, form);
    await flushTasks();
    expect(mounted.root.querySelector('[data-region="binding-confirmation"]')).toBeNull();
    expect(mounted.root.querySelector('[role="alert"]')?.textContent).toContain(
      "请选择已加载的活跃普通账号",
    );

    form = mounted.root.querySelector(
      '[data-form="prepare-linked-user"]',
    ) as HTMLFormElement | null;
    select = form?.querySelector('select[name="linkedUserId"]') as HTMLSelectElement | null;
    if (select !== null) {
      select.value = activeUserA.id;
    }
    submit(mounted.window, form);
    await flushTasks();
    const identity = mounted.root.querySelector('[data-region="binding-confirmation"]');
    expect(identity?.textContent).toContain(activeUserA.username);
    expect(identity?.textContent).toContain(activeUserA.displayName);
    expect(identity?.textContent).toContain(activeUserA.id);
    expect(identity?.textContent).toContain("活跃");

    click(mounted.window, mounted.root.querySelector('[data-action="confirm-linked-user"]'));
    await flushTasks();
    expect(mounted.app.getState().pendingActions.has("bind-linked-user")).toBe(true);
    expect(bindLinkedUser).toHaveBeenCalledTimes(1);

    click(mounted.window, mounted.root.querySelector('[data-action="cancel-linked-user"]'));
    await flushTasks();
    expect(
      mounted.root.querySelector('[data-region="binding-confirmation"]')?.textContent,
    ).toContain(activeUserA.id);
    expect(mounted.root.querySelector('[data-form="prepare-linked-user"]')).toBeNull();
    expect(bindLinkedUser).toHaveBeenCalledTimes(1);

    binding.resolve({});
    await flushTasks();
    await flushTasks();
    expect(mounted.root.querySelector('[data-region="linked-user-binding"]')).toBeNull();
  });

  it("locks every dangerous action for a room across close and reopen", async () => {
    const deletion = deferred<unknown>();
    const softDeleteRoom = vi.fn(async () => deletion.promise);
    const transferOwnership = vi.fn(async () => undefined);
    const api = createApi({
      listUsers: vi.fn(async () => ({ users: [activeUserA, activeUserB] })),
      listRooms: vi.fn(async () => ({ rooms: [activeRoom] })),
      listRoomMembers: vi.fn(async () => ({ members: roomMembers })),
      softDeleteRoom,
      transferOwnership,
    });
    const mounted = await mountConsole(api);

    click(mounted.window, queryButton(mounted.root, "open-room", activeRoom.roomId));
    await flushTasks();
    click(
      mounted.window,
      mounted.root.querySelector(
        '[data-action="prepare-room-action"][data-room-action="soft-delete"]',
      ),
    );
    click(mounted.window, mounted.root.querySelector('[data-action="confirm-room-action"]'));
    await flushTasks();
    expect(mounted.app.getState().pendingActions.has(`room:${activeRoom.roomId}`)).toBe(true);
    expect(softDeleteRoom).toHaveBeenCalledTimes(1);

    click(mounted.window, mounted.root.querySelector('[data-action="close-drawer"]'));
    click(mounted.window, queryButton(mounted.root, "open-room", activeRoom.roomId));
    await flushTasks();
    const transferTarget = mounted.root.querySelector(
      '[data-field="transfer-target"]',
    ) as HTMLSelectElement | null;
    if (transferTarget !== null) {
      transferTarget.value = activeUserB.id;
    }
    click(
      mounted.window,
      mounted.root.querySelector(
        '[data-action="prepare-room-action"][data-room-action="transfer"]',
      ),
    );
    await flushTasks();
    expect(mounted.root.querySelector('[data-action="confirm-room-action"]')).toBeNull();
    expect(transferOwnership).not.toHaveBeenCalled();

    deletion.resolve({});
    await flushTasks();
    await flushTasks();
  });
});

describe("administrator modal focus and lifecycle", () => {
  it("makes the drawer modal, traps Tab, handles Escape, and restores stable focus", async () => {
    const api = createApi({
      listUsers: vi.fn(async () => ({ users: [activeUserA, activeUserB] })),
      listRooms: vi.fn(async () => ({ rooms: [activeRoom] })),
      listRoomMembers: vi.fn(async () => ({ members: roomMembers })),
    });
    const mounted = await mountConsole(api);
    const opener = queryButton(mounted.root, "open-room", activeRoom.roomId);
    opener.focus();
    click(mounted.window, opener);
    await flushTasks();

    const dialog = mounted.root.querySelector('[data-region="drawer"]') as HTMLElement | null;
    expect(dialog?.getAttribute("role")).toBe("dialog");
    expect(dialog?.getAttribute("aria-modal")).toBe("true");
    const close = mounted.root.querySelector(
      '[data-action="close-drawer"]',
    ) as HTMLButtonElement | null;
    expect(mounted.window.document.activeElement).toBe(close);
    const focusable = [
      ...(dialog?.querySelectorAll("button:not(:disabled), select:not(:disabled)") ?? []),
    ] as HTMLElement[];
    const last = focusable.at(-1);
    expect(last).toBeDefined();

    last?.focus();
    last?.dispatchEvent(
      new mounted.window.KeyboardEvent("keydown", {
        key: "Tab",
        bubbles: true,
      }) as unknown as Event,
    );
    expect(mounted.window.document.activeElement).toBe(close);

    close?.focus();
    close?.dispatchEvent(
      new mounted.window.KeyboardEvent("keydown", {
        key: "Tab",
        shiftKey: true,
        bubbles: true,
      }) as unknown as Event,
    );
    expect(mounted.window.document.activeElement).toBe(last);

    last?.dispatchEvent(
      new mounted.window.KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
      }) as unknown as Event,
    );
    await flushTasks();
    expect(mounted.root.querySelector('[data-region="drawer"]')).toBeNull();
    expect(mounted.window.document.activeElement).toBe(
      queryButton(mounted.root, "open-room", activeRoom.roomId),
    );

    click(mounted.window, mounted.root.querySelector('[data-nav-view="rooms"]'));
    const roomQuery = mounted.root.querySelector(
      '[data-filter="room-query"]',
    ) as HTMLInputElement | null;
    roomQuery?.focus();
    if (roomQuery !== null) {
      roomQuery.value = "管理员";
      roomQuery.dispatchEvent(
        new mounted.window.Event("change", { bubbles: true }) as unknown as Event,
      );
    }
    expect(mounted.window.document.activeElement).toBe(
      mounted.root.querySelector('[data-filter="room-query"]'),
    );
  });

  it("aborts initial reads and prevents a destroyed start from rendering later", async () => {
    const onboardingResult = deferred<unknown>();
    let onboardingSignal: AbortSignal | undefined;
    const api = createApi({
      onboarding: vi.fn(async (signal?: AbortSignal) => {
        onboardingSignal = signal;
        return onboardingResult.promise;
      }),
    });
    const mounted = mountConsoleWithoutStarting(api);

    const starting = mounted.app.start();
    await flushTasks();
    mounted.app.destroy();
    expect(onboardingSignal?.aborted).toBe(true);
    onboardingResult.resolve({
      administrator: {
        id: "admin-1",
        username: "SyncAdmin",
        linkedUserId: activeUserA.id,
      },
      onboarding: {
        passwordChangeRequired: false,
        totpEnrollmentRequired: false,
      },
    });
    await starting;
    await flushTasks();
    expect(mounted.root.childNodes).toHaveLength(0);
  });

  it("aborts login and mutation work and never zombie-renders after destroy", async () => {
    const loginResult = deferred<unknown>();
    let loginSignal: AbortSignal | undefined;
    const loginApi = createApi({
      onboarding: vi.fn(async () => {
        throw new AdminApiError("ADMIN_SESSION_INVALID", 401, undefined);
      }),
      login: vi.fn(async (_credentials: unknown, signal?: AbortSignal) => {
        void _credentials;
        loginSignal = signal;
        return loginResult.promise;
      }),
    });
    const loginMounted = await mountConsole(loginApi);
    vi.stubGlobal("FormData", loginMounted.window.FormData);
    setInput(loginMounted.root, "username", "SyncAdmin");
    setInput(loginMounted.root, "password", "administrator horse battery");
    setInput(loginMounted.root, "totp", "123456");
    submit(
      loginMounted.window,
      loginMounted.root.querySelector('[data-form="login"]') as HTMLFormElement | null,
    );
    await flushTasks();
    loginMounted.app.destroy();
    expect(loginSignal?.aborted).toBe(true);
    loginResult.resolve({});
    await flushTasks();
    expect(loginMounted.root.childNodes).toHaveLength(0);

    const mutationResult = deferred<unknown>();
    let mutationSignal: AbortSignal | undefined;
    const approveUser = vi.fn(async (_userId: string, signal?: AbortSignal) => {
      void _userId;
      mutationSignal = signal;
      return mutationResult.promise;
    });
    const mutationApi = createApi({
      listUsers: vi.fn(async () => ({ users: [pendingUserA] })),
      approveUser,
    });
    const mutationMounted = await mountConsole(mutationApi);
    click(
      mutationMounted.window,
      queryButton(mutationMounted.root, "approve-user", pendingUserA.id),
    );
    await flushTasks();
    mutationMounted.app.destroy();
    expect(mutationSignal?.aborted).toBe(true);
    mutationResult.resolve({});
    await flushTasks();
    expect(mutationMounted.root.childNodes).toHaveLength(0);
  });
});

describe("administrator responsive and announcement boundary", () => {
  it("keeps mobile logout visible, scopes live announcements, and uses AA light tones", async () => {
    const [indexSource, styleSource] = await Promise.all([
      readFile(resolve(publicDirectory, "index.html"), "utf8"),
      readFile(resolve(publicDirectory, "style.css"), "utf8"),
    ]);
    expect(indexSource).not.toMatch(/data-admin-app[^>]*aria-live/iu);

    const mobile = styleSource.match(
      /@media \(max-width: 720px\) \{(?<rules>[\s\S]*?)\n\}\n\n@media \(min-resolution/u,
    )?.groups?.rules;
    expect(mobile).toBeDefined();
    expect(mobile).not.toMatch(/\.sidebar-brand,\s*\.sidebar-identity\s*\{\s*display:\s*none/iu);
    expect(mobile).toMatch(/\.sidebar-brand\s*\{\s*display:\s*none/iu);
    expect(mobile).toMatch(/\.sidebar-identity\s*\{[\s\S]*display:\s*grid/iu);

    const lightRoot = styleSource.match(/^:root \{(?<rules>[\s\S]*?)\n\}/u)?.groups?.rules ?? "";
    const success = cssHexVariable(lightRoot, "--sa-success");
    const warning = cssHexVariable(lightRoot, "--sa-warning");
    expect(contrastRatio(success, "#ffffff")).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(warning, "#ffffff")).toBeGreaterThanOrEqual(4.5);
    const contrastRules =
      styleSource.match(
        /@media \(prefers-contrast: more\), \(forced-colors: active\) \{(?<rules>[\s\S]*?)\n\}/u,
      )?.groups?.rules ?? "";
    expect(contrastRules).toContain("--sa-success:");
    expect(contrastRules).toContain("--sa-warning:");
  });
});

describe("administrator task workspace regressions", () => {
  it.each(["create", "revoke"])(
    "holds activation %s while a complete refresh is in flight",
    async (action) => {
      const grant = {
        id: "grant-1",
        note: "fixture",
        keyTail: "12345678",
        status: "ACTIVE",
        account: null,
        expiresAt: "2026-12-01T00:00:00Z",
        usedAt: null,
        revokedAt: null,
        createdAt: "2026-10-25T00:00:00Z",
      };
      const snapshot = deferred<{ grants: (typeof grant)[] }>();
      let reads = 0;
      const createActivationGrant = vi.fn(async () => ({ activationKey: "fixture-key", grant }));
      const revokeActivationGrant = vi.fn(async () => ({ ...grant, status: "REVOKED" }));
      const mounted = await mountConsole(
        createApi({
          listActivationGrants: vi.fn(async () =>
            ++reads === 1 ? { grants: [grant] } : snapshot.promise,
          ),
          createActivationGrant,
          revokeActivationGrant,
        }),
      );
      click(mounted.window, mounted.root.querySelector('[data-nav-view="activation-keys"]'));
      setInput(mounted.root, "note", "fixture note");
      click(mounted.window, mounted.root.querySelector('[data-action="refresh-data"]'));
      await flushTasks();
      if (action === "create") {
        expect(
          mounted.root.querySelector('form[data-form="activation-grant"] button:disabled'),
        ).not.toBeNull();
        submit(mounted.window, mounted.root.querySelector('[data-form="activation-grant"]'));
      } else {
        const revoke = mounted.root.querySelector('[data-action="revoke-activation-grant"]');
        expect(revoke?.hasAttribute("disabled")).toBe(true);
        click(mounted.window, revoke);
      }
      await flushTasks();
      expect(createActivationGrant).not.toHaveBeenCalled();
      expect(revokeActivationGrant).not.toHaveBeenCalled();
      snapshot.resolve({ grants: [grant] });
      await flushTasks();
      await flushTasks();
      expect(
        mounted.root.querySelector('[data-action="revoke-activation-grant"]:disabled'),
      ).toBeNull();
      mounted.app.destroy();
    },
  );

  it("does not reenter DOM replacement when a focused field emits its final change", async () => {
    const mounted = await mountConsole(createApi());
    click(mounted.window, mounted.root.querySelector('[data-nav-view="rooms"]'));
    const replace = mounted.root.replaceChildren.bind(mounted.root);
    let reentered = false;
    let inside = false;
    const replacement = vi.spyOn(mounted.root, "replaceChildren").mockImplementation((...nodes) => {
      if (inside) reentered = true;
      inside = true;
      const input = mounted.root.querySelector('[data-filter="room-query"]');
      input?.dispatchEvent(new mounted.window.Event("change", { bubbles: true }));
      replace(...nodes);
      inside = false;
    });
    click(mounted.window, mounted.root.querySelector('[data-nav-view="users"]'));
    expect(reentered).toBe(false);
    expect(mounted.root.querySelector('[data-filter="user-query"]')).not.toBeNull();
    replacement.mockRestore();
    mounted.app.destroy();
  });

  it("loads pending accounts independently from the latest all-status user page and labels its bounded scope", async () => {
    const oldPending = {
      ...pendingUserA,
      id: "old-pending",
      createdAt: "2025-01-01T00:00:00.000Z",
    };
    const listUsers = vi.fn(async (filters: { status?: string }) =>
      filters.status === "PENDING"
        ? { users: [oldPending], total: 209 }
        : { users: [activeUserA], total: 500 },
    );
    const mounted = await mountConsole(createApi({ listUsers }));
    expect(
      mounted.root.querySelector('[data-action="approve-user"][data-user-id="old-pending"]'),
    ).not.toBeNull();
    expect(mounted.root.querySelector("caption")?.textContent).toContain("1 / 209");
    expect(listUsers).toHaveBeenCalledWith({ status: "PENDING", limit: 200 }, expect.anything());
    mounted.app.destroy();
  });

  it("opens deleted room recovery without the active-only members read and preserves a failed recovery confirmation", async () => {
    const members = vi.fn(async () => {
      throw new AdminApiError("ADMIN_READ_NOT_FOUND", 404, "fixture");
    });
    const restore = vi.fn(async () => {
      throw new AdminApiError("ORDINARY_ROOM_LIMIT_REACHED", 409, "fixture");
    });
    const mounted = await mountConsole(
      createApi({
        listRooms: vi.fn(async () => ({ rooms: [{ ...activeRoom, lifecycle: "DELETED" }] })),
        listRoomMembers: members,
        restoreRoom: restore,
      }),
    );
    click(mounted.window, mounted.root.querySelector('[data-nav-view="rooms"]'));
    click(mounted.window, queryButton(mounted.root, "open-room", activeRoom.roomId));
    await flushTasks();
    expect(members).not.toHaveBeenCalled();
    click(mounted.window, mounted.root.querySelector('[data-room-action="restore"]'));
    click(mounted.window, mounted.root.querySelector('[data-action="confirm-room-action"]'));
    await flushTasks();
    expect(restore).toHaveBeenCalledWith(activeRoom.roomId, "ADMIN_RECOVERY", expect.anything());
    expect(mounted.root.querySelector('[data-region="drawer"]')?.textContent).toContain(
      "普通房间容量已满",
    );
    expect(mounted.root.querySelector('[data-action="confirm-room-action"]')).not.toBeNull();
    mounted.app.destroy();
  });

  it("preserves an unsent activation note across task navigation and an explicit data refresh", async () => {
    const mounted = await mountConsole(createApi());
    click(mounted.window, mounted.root.querySelector('[data-nav-view="activation-keys"]'));
    setInput(mounted.root, "note", "设计组的新成员");
    click(mounted.window, mounted.root.querySelector('[data-nav-view="users"]'));
    click(mounted.window, mounted.root.querySelector('[data-nav-view="activation-keys"]'));
    expect(
      (mounted.root.querySelector('input[name="note"]') as unknown as HTMLInputElement)?.value,
    ).toBe("设计组的新成员");
    click(mounted.window, mounted.root.querySelector('[data-action="refresh-data"]'));
    await flushTasks();
    await flushTasks();
    expect(
      (mounted.root.querySelector('input[name="note"]') as unknown as HTMLInputElement)?.value,
    ).toBe("设计组的新成员");
    expect(mounted.root.querySelector('[data-region="mutation-notice"]')?.textContent).toContain(
      "管理数据已刷新",
    );
    mounted.app.destroy();
  });
});

function createApi(overrides: Record<string, unknown> = {}) {
  return {
    login: vi.fn(async () => ({})),
    logout: vi.fn(async () => undefined),
    onboarding: vi.fn(async () => ({
      administrator: {
        id: "admin-1",
        username: "SyncAdmin",
        linkedUserId: activeUserA.id,
      },
      onboarding: {
        passwordChangeRequired: false,
        totpEnrollmentRequired: false,
      },
    })),
    totpEnrollment: vi.fn(async () => ({
      secret: "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP",
      otpauthUri: "otpauth://totp/SyncAction%3ASyncAdmin",
    })),
    completeOnboarding: vi.fn(async () => principal(activeUserA.id)),
    me: vi.fn(async () => principal(activeUserA.id)),
    bindLinkedUser: vi.fn(async () => ({})),
    listUsers: vi.fn(async () => ({ users: [activeUserA] })),
    listUserDevices: vi.fn(async () => ({ devices: [] })),
    approveUser: vi.fn(async () => undefined),
    suspendUser: vi.fn(async () => undefined),
    revokeUser: vi.fn(async () => undefined),
    revokeAllSessions: vi.fn(async () => undefined),
    revokeDevice: vi.fn(async () => undefined),
    issuePasswordReset: vi.fn(async () => undefined),
    listRooms: vi.fn(async () => ({ rooms: [activeRoom] })),
    listRoomMembers: vi.fn(async () => ({ members: roomMembers })),
    softDeleteRoom: vi.fn(async () => undefined),
    restoreRoom: vi.fn(async () => undefined),
    transferOwnership: vi.fn(async () => undefined),
    listAuditEvents: vi.fn(async () => ({ events: [] })),
    diagnostics: vi.fn(async () => diagnostics()),
    ...overrides,
  } as unknown as ReturnType<typeof createAdminApi>;
}

async function mountConsole(api: ReturnType<typeof createAdminApi>) {
  const mounted = mountConsoleWithoutStarting(api);
  await mounted.app.start();
  return mounted;
}

function mountConsoleWithoutStarting(api: ReturnType<typeof createAdminApi>) {
  const window = new Window({ url: publicOrigin });
  const root = window.document.createElement("div");
  window.document.body.append(root);
  const app = createConsoleApp({
    root: root as unknown as HTMLElement,
    document: window.document as unknown as Document,
    api,
  });
  return { window, root, app };
}

function principal(linkedUserId: string | null) {
  return {
    administratorId: "admin-1",
    username: "SyncAdmin",
    linkedUserId,
    sessionId: "session-1",
    passwordChangeRequired: false,
    totpEnrollmentRequired: false,
  };
}

function diagnostics() {
  return {
    database: "ready" as const,
    counts: {
      users: 4,
      pendingUsers: 2,
      activeUsers: 2,
      suspendedUsers: 0,
      revokedUsers: 0,
      rooms: 1,
      activeDeviceSessions: 2,
    },
  };
}

function queryButton(root: unknown, action: string, id: string): HTMLButtonElement {
  const domRoot = root as unknown as HTMLElement;
  const identifier = action === "open-room" ? `data-room-id="${id}"` : `data-user-id="${id}"`;
  const button = domRoot.querySelector(
    `[data-action="${action}"][${identifier}]`,
  ) as HTMLButtonElement | null;
  expect(button).not.toBeNull();
  if (button === null) {
    throw new Error("BUTTON_MISSING");
  }
  return button;
}

function click(window: Window, target: unknown) {
  expect(target).not.toBeNull();
  const eventTarget = target as {
    dispatchEvent(event: unknown): boolean;
  };
  eventTarget.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
}

function submit(window: Window, form: unknown) {
  expect(form).not.toBeNull();
  const eventTarget = form as {
    dispatchEvent(event: unknown): boolean;
  };
  eventTarget.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
}

function setInput(root: unknown, name: string, value: string) {
  const domRoot = root as unknown as HTMLElement;
  const input = domRoot.querySelector(`input[name="${name}"]`) as HTMLInputElement | null;
  expect(input).not.toBeNull();
  if (input !== null) {
    input.value = value;
  }
}

function deferred<T>() {
  let resolvePromise!: (value: T | PromiseLike<T>) => void;
  let rejectPromise!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromiseValue, rejectPromiseValue) => {
    resolvePromise = resolvePromiseValue;
    rejectPromise = rejectPromiseValue;
  });
  return { promise, resolve: resolvePromise, reject: rejectPromise };
}

async function flushTasks() {
  await Promise.resolve();
  await new Promise<void>((resolveTask) => {
    setTimeout(resolveTask, 0);
  });
}

function cssHexVariable(rules: string, name: string) {
  const match = new RegExp(`${name}:\\s*(#[0-9a-f]{6})`, "iu").exec(rules);
  if (match?.[1] === undefined) {
    throw new Error(`Missing ${name}`);
  }
  return match[1];
}

function contrastRatio(foreground: string, background: string) {
  const foregroundLuminance = relativeLuminance(foreground);
  const backgroundLuminance = relativeLuminance(background);
  const light = Math.max(foregroundLuminance, backgroundLuminance);
  const dark = Math.min(foregroundLuminance, backgroundLuminance);
  return (light + 0.05) / (dark + 0.05);
}

function relativeLuminance(hex: string) {
  const channels = [1, 3, 5].map((index) => Number.parseInt(hex.slice(index, index + 2), 16));
  const [red = 0, green = 0, blue = 0] = channels.map((channel) => {
    const normalized = channel / 255;
    return normalized <= 0.04045 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
  });
  return red * 0.2126 + green * 0.7152 + blue * 0.0722;
}

describe("administrator authentication loss", () => {
  it.each([
    ["ADMIN_SESSION_INVALID", 401],
    ["ADMIN_WEBOS_LEASE_INACTIVE", 401],
    ["ADMIN_WEBOS_LEASE_INACTIVE", 403],
  ])("clears protected state and cancels detail reads on %s (%s)", async (code, status) => {
    const members = deferred<unknown>();
    let detailSignal: AbortSignal | undefined;
    const api = createApi({
      listRoomMembers: vi.fn(async (_roomId: string, signal?: AbortSignal) => {
        detailSignal = signal;
        return members.promise;
      }),
    });
    const mounted = await mountConsole(api);
    const state = mounted.app.getState();
    state.oneTimeActivation = {
      activationKey: "sak_private-once-only",
      grant: {} as NonNullable<typeof state.oneTimeActivation>["grant"],
    };
    state.totpEnrollment = { secret: "private-setup-secret", otpauthUri: "otpauth://private" };
    state.activationDraft = "private account note";
    state.devicesByUserId.set(activeUserA.id, [
      { deviceId: "private-device", activeSessionCount: 1, lastRotatedAt: "2026-10-01" },
    ]);
    state.selectedUserId = activeUserA.id;
    state.bindingTargetUserId = activeUserB.id;
    state.userFilters.query = "private user search";
    state.roomFilters.query = "private room search";
    click(mounted.window, queryButton(mounted.root, "open-room", activeRoom.roomId));
    await flushTasks();
    vi.mocked(api.listUsers).mockRejectedValue(new AdminApiError(code, status, "expired-request"));

    click(mounted.window, mounted.root.querySelector('[data-action="refresh-data"]'));
    await flushTasks();
    await flushTasks();

    expect(mounted.root.getAttribute("data-authenticated")).toBe("false");
    expect(mounted.root.querySelector('[data-form="login"]')).not.toBeNull();
    expect(mounted.root.textContent).not.toContain(activeRoom.name);
    expect(mounted.root.textContent).not.toContain(activeUserA.displayName);
    expect(state.principal).toBeNull();
    expect(state.onboarding).toBeNull();
    expect(state.totpEnrollment).toBeNull();
    expect(state.oneTimeActivation).toBeNull();
    expect(state.activationDraft).toBe("");
    expect(state.users).toEqual([]);
    expect(state.pendingUsers).toEqual([]);
    expect(state.rooms).toEqual([]);
    expect(state.auditEvents).toEqual([]);
    expect(state.activationGrants).toEqual([]);
    expect(state.diagnostics.counts.activeUsers).toBe(0);
    expect(state.devicesByUserId.size).toBe(0);
    expect(state.selectedUserId).toBeNull();
    expect(state.drawer).toBeNull();
    expect(state.bindingTargetUserId).toBeNull();
    expect(state.userFilters.query).toBe("");
    expect(state.roomFilters.query).toBe("");
    expect(state.refreshedAt).toBeNull();
    expect(state.pendingActions.size).toBe(0);
    expect(detailSignal?.aborted).toBe(true);
    expect(api.login).not.toHaveBeenCalled();
    expect(mounted.root.textContent).not.toContain(code);

    const username = mounted.root.querySelector('input[name="username"]');
    expect(mounted.window.document.activeElement).toBe(username);
    members.resolve({ members: roomMembers });
    await flushTasks();
    expect(state.drawer).toBeNull();
    expect(mounted.root.getAttribute("data-authenticated")).toBe("false");
    mounted.app.destroy();
  });

  it("retains an authenticated workspace when its lease check is unavailable", async () => {
    const api = createApi();
    const mounted = await mountConsole(api);
    vi.mocked(api.listUsers).mockRejectedValue(
      new AdminApiError("ADMIN_WEBOS_UNAVAILABLE", 503, undefined),
    );
    click(mounted.window, mounted.root.querySelector('[data-action="refresh-data"]'));
    await flushTasks();
    await flushTasks();
    expect(mounted.app.getState().authenticated).toBe(true);
    expect(mounted.app.getState().users).toEqual([activeUserA]);
    expect(mounted.root.querySelector('[data-form="login"]')).toBeNull();
    expect(mounted.root.querySelector('[data-region="mutation-error"]')?.textContent).toContain(
      "稍后重试",
    );
    expect(api.logout).not.toHaveBeenCalled();
    mounted.app.destroy();
  });

  it("fences late onboarding responses without replacing the new login's fields or focus", async () => {
    const api = createApi();
    const mounted = await mountConsole(api);
    const oldOnboarding = deferred<unknown>();
    vi.mocked(api.onboarding).mockImplementationOnce(async () => oldOnboarding.promise);
    const staleStart = mounted.app.start();
    await flushTasks();
    vi.mocked(api.listUsers).mockRejectedValue(
      new AdminApiError("ADMIN_WEBOS_LEASE_INACTIVE", 401, undefined),
    );
    click(mounted.window, mounted.root.querySelector('[data-action="refresh-data"]'));
    await flushTasks();
    await flushTasks();
    setInput(mounted.root, "username", "NextAdmin");
    setInput(mounted.root, "password", "new login draft");
    const password = mounted.root.querySelector(
      'input[name="password"]',
    ) as unknown as HTMLInputElement;
    password.focus();
    oldOnboarding.resolve({
      administrator: { id: "old-admin", username: "OldAdmin", linkedUserId: null },
      onboarding: { passwordChangeRequired: false, totpEnrollmentRequired: false },
    });
    await staleStart;
    await flushTasks();
    expect(mounted.app.getState().authenticated).toBe(false);
    expect(mounted.root.querySelector('input[name="password"]')).toBe(password);
    expect(password.value).toBe("new login draft");
    expect(mounted.window.document.activeElement).toBe(password);
    expect(
      (mounted.root.querySelector('input[name="username"]') as unknown as HTMLInputElement).value,
    ).toBe("NextAdmin");
    mounted.app.destroy();
  });

  it("does not let an old mutation clear the new session's pending action", async () => {
    const oldWrite = deferred<unknown>();
    const newWrite = deferred<unknown>();
    const api = createApi({ listUsers: vi.fn(async () => ({ users: [pendingUserA] })) });
    vi.mocked(api.approveUser)
      .mockImplementationOnce(async () => oldWrite.promise)
      .mockImplementationOnce(async () => newWrite.promise);
    const mounted = await mountConsole(api);
    click(mounted.window, queryButton(mounted.root, "approve-user", pendingUserA.id));
    await flushTasks();
    vi.mocked(api.listRoomMembers).mockRejectedValueOnce(
      new AdminApiError("ADMIN_WEBOS_LEASE_INACTIVE", 401, undefined),
    );
    click(mounted.window, queryButton(mounted.root, "open-room", activeRoom.roomId));
    await flushTasks();
    setInput(mounted.root, "username", "SyncAdmin");
    setInput(mounted.root, "password", "administrator horse battery");
    submit(mounted.window, mounted.root.querySelector('[data-form="login"]'));
    await flushTasks();
    await flushTasks();
    expect(mounted.app.getState().authenticated).toBe(true);
    click(mounted.window, queryButton(mounted.root, "approve-user", pendingUserA.id));
    await flushTasks();
    oldWrite.resolve({});
    await flushTasks();
    expect(mounted.app.getState().pendingActions.has(`approve:${pendingUserA.id}`)).toBe(true);
    expect(queryButton(mounted.root, "approve-user", pendingUserA.id).disabled).toBe(true);
    newWrite.resolve({});
    await flushTasks();
    await flushTasks();
    expect(mounted.app.getState().pendingActions.size).toBe(0);
    mounted.app.destroy();
  });

  it("clears protected data when a successful write's follow-up read rejects the session", async () => {
    const api = createApi({ listUsers: vi.fn(async () => ({ users: [pendingUserA] })) });
    const mounted = await mountConsole(api);
    vi.mocked(api.listUsers).mockRejectedValue(
      new AdminApiError("ADMIN_SESSION_INVALID", 401, undefined),
    );
    click(mounted.window, queryButton(mounted.root, "approve-user", pendingUserA.id));
    await flushTasks();
    await flushTasks();
    expect(api.approveUser).toHaveBeenCalledOnce();
    expect(mounted.app.getState().authenticated).toBe(false);
    expect(mounted.app.getState().users).toEqual([]);
    expect(mounted.app.getState().refreshWarning).toBeNull();
    expect(mounted.app.getState().notice).toBeNull();
    expect(mounted.root.querySelector('[data-form="login"]')).not.toBeNull();
    expect(mounted.root.textContent).not.toContain("账号已批准");
    mounted.app.destroy();
  });

  it("ignores a cancelled detail request's late unauthorized response", async () => {
    const oldDetail = deferred<unknown>();
    let detailSignal: AbortSignal | undefined;
    const api = createApi({
      listRoomMembers: vi.fn(async (_roomId: string, signal?: AbortSignal) => {
        detailSignal = signal;
        return oldDetail.promise;
      }),
      listUserDevices: vi.fn(async () => ({
        devices: [{ deviceId: "new-device", activeSessionCount: 1, lastRotatedAt: "2026-10-01" }],
      })),
    });
    const mounted = await mountConsole(api);
    click(mounted.window, queryButton(mounted.root, "open-room", activeRoom.roomId));
    await flushTasks();
    click(mounted.window, mounted.root.querySelector('[data-nav-view="users"]'));
    click(mounted.window, queryButton(mounted.root, "view-devices", activeUserA.id));
    await flushTasks();
    expect(detailSignal?.aborted).toBe(true);
    oldDetail.reject(new AdminApiError("ADMIN_WEBOS_LEASE_INACTIVE", 401, undefined));
    await flushTasks();
    expect(mounted.app.getState().authenticated).toBe(true);
    expect(mounted.app.getState().selectedUserId).toBe(activeUserA.id);
    expect(mounted.app.getState().devicesByUserId.get(activeUserA.id)?.[0]?.deviceId).toBe(
      "new-device",
    );
    expect(mounted.root.querySelector('[data-form="login"]')).toBeNull();
    mounted.app.destroy();
  });

  it("keeps native invalid-credentials errors on the login form and permits a later native login", async () => {
    const api = createApi();
    vi.mocked(api.onboarding).mockRejectedValueOnce(
      new AdminApiError("ADMIN_SESSION_INVALID", 401, undefined),
    );
    vi.mocked(api.login).mockRejectedValueOnce(
      new AdminApiError("ADMIN_INVALID_CREDENTIALS", 401, undefined),
    );
    const mounted = await mountConsole(api);
    setInput(mounted.root, "username", "SyncAdmin");
    setInput(mounted.root, "password", "wrong password");
    submit(mounted.window, mounted.root.querySelector('[data-form="login"]'));
    await flushTasks();
    expect(mounted.root.textContent).toContain("管理员账号、密码或动态验证码无效");
    expect(mounted.app.getState().authenticated).toBe(false);
    expect(api.login).toHaveBeenCalledOnce();
    setInput(mounted.root, "username", "SyncAdmin");
    setInput(mounted.root, "password", "administrator horse battery");
    submit(mounted.window, mounted.root.querySelector('[data-form="login"]'));
    await flushTasks();
    await flushTasks();
    expect(mounted.app.getState().authenticated).toBe(true);
    expect(mounted.root.querySelector('[data-form="login"]')).toBeNull();
    expect(api.logout).not.toHaveBeenCalled();
    mounted.app.destroy();
  });

  it("clears the same protected state on normal logout and fences a late device result", async () => {
    const devices = deferred<unknown>();
    let deviceSignal: AbortSignal | undefined;
    const api = createApi({
      listUserDevices: vi.fn(async (_userId: string, signal?: AbortSignal) => {
        deviceSignal = signal;
        return devices.promise;
      }),
    });
    const mounted = await mountConsole(api);
    click(mounted.window, mounted.root.querySelector('[data-nav-view="users"]'));
    click(mounted.window, queryButton(mounted.root, "view-devices", activeUserA.id));
    await flushTasks();
    click(mounted.window, mounted.root.querySelector('[data-action="logout"]'));
    await flushTasks();
    expect(deviceSignal?.aborted).toBe(true);
    expect(mounted.app.getState().authenticated).toBe(false);
    expect(mounted.app.getState().users).toEqual([]);
    expect(mounted.app.getState().diagnostics.counts.activeUsers).toBe(0);
    expect(mounted.app.getState().pendingActions.size).toBe(0);
    devices.resolve({
      devices: [
        { deviceId: "late-private-device", activeSessionCount: 1, lastRotatedAt: "2026-10-01" },
      ],
    });
    await flushTasks();
    expect(mounted.app.getState().devicesByUserId.size).toBe(0);
    expect(mounted.app.getState().selectedUserId).toBeNull();
    expect(mounted.root.querySelector('[data-form="login"]')).not.toBeNull();
    mounted.app.destroy();
  });

  it("fences an onboarding commit when another request rejects after its API guard passes", async () => {
    const write = deferred<unknown>();
    const api = createApi({
      listUsers: vi.fn(async () => ({ users: [pendingUserA] })),
      approveUser: vi.fn(async () => write.promise),
    });
    const mounted = await mountConsole(api);
    click(mounted.window, queryButton(mounted.root, "approve-user", pendingUserA.id));
    await flushTasks();
    vi.mocked(api.onboarding).mockImplementationOnce(() => {
      const response = Promise.resolve({
        administrator: { id: "old-admin", username: "OldAdmin", linkedUserId: null },
        onboarding: { passwordChangeRequired: false, totpEnrollmentRequired: false },
      });
      void response.then(() =>
        write.reject(new AdminApiError("ADMIN_WEBOS_LEASE_INACTIVE", 401, undefined)),
      );
      return response;
    });
    await mounted.app.start();
    await flushTasks();
    expect(mounted.app.getState().authenticated).toBe(false);
    expect(mounted.app.getState().onboarding).toBeNull();
    expect(mounted.app.getState().users).toEqual([]);
    expect(mounted.root.querySelector('[data-form="login"]')).not.toBeNull();
    mounted.app.destroy();
  });

  it("fences a complete snapshot commit after every API response has passed its guard", async () => {
    const write = deferred<unknown>();
    const api = createApi({
      listUsers: vi.fn(async () => ({ users: [pendingUserA] })),
      approveUser: vi.fn(async () => write.promise),
    });
    const mounted = await mountConsole(api);
    click(mounted.window, queryButton(mounted.root, "approve-user", pendingUserA.id));
    await flushTasks();
    vi.mocked(api.listUsers).mockImplementation((filters = {}) => {
      const response = Promise.resolve({ users: [pendingUserA] });
      if (filters.status === "PENDING") {
        void response.then(() =>
          queueMicrotask(() =>
            write.reject(new AdminApiError("ADMIN_WEBOS_LEASE_INACTIVE", 401, undefined)),
          ),
        );
      }
      return response;
    });
    await mounted.app.start();
    await flushTasks();
    expect(mounted.app.getState().principal).toBeNull();
    expect(mounted.app.getState().users).toEqual([]);
    expect(mounted.app.getState().rooms).toEqual([]);
    expect(mounted.app.getState().authenticated).toBe(false);
    expect(mounted.root.querySelector('[data-form="login"]')).not.toBeNull();
    mounted.app.destroy();
  });
});

describe("administrator live regions, modal inertness, focus fallbacks, and disclosures", () => {
  it("preserves persistent shell live regions across renders and announces errors, notices, warnings, and filter counts", async () => {
    let userReadCount = 0;
    const listUsers = vi.fn(async (filters: { status?: string }) => {
      if (filters.status === "PENDING") return { users: [pendingUserA] };
      userReadCount += 1;
      if (userReadCount === 2) {
        throw new AdminApiError("ADMIN_RESPONSE_INVALID", 502, "refresh-request");
      }
      return { users: [activeUserA, activeUserB, pendingUserA] };
    });
    const listRooms = vi.fn(async () => ({
      rooms: [
        activeRoom,
        {
          ...activeRoom,
          roomId: "room-deleted",
          name: "已归档房间",
          lifecycle: "DELETED" as const,
          quotaClass: "ORDINARY" as const,
        },
      ],
    }));
    const api = createApi({
      listUsers,
      listRooms,
      approveUser: vi.fn(async () => undefined),
      me: vi.fn(async () => principal(null)),
    });
    const mounted = await mountConsole(api);

    const shellNode = mounted.root.querySelector(".console-shell");
    const alertNode = mounted.root.querySelector('[data-live-region="alert"]');
    const statusNode = mounted.root.querySelector('[data-live-region="status"]');
    expect(shellNode).not.toBeNull();
    expect(alertNode?.getAttribute("role")).toBe("alert");
    expect(statusNode?.getAttribute("role")).toBe("status");
    expect(statusNode?.getAttribute("aria-live")).toBe("polite");

    // Trigger notice + refresh warning via approval whose follow-up projection fails.
    click(mounted.window, queryButton(mounted.root, "approve-user", pendingUserA.id));
    await flushTasks();
    await flushTasks();
    expect(mounted.root.querySelector(".console-shell")).toBe(shellNode);
    expect(mounted.root.querySelector('[data-live-region="status"]')).toBe(statusNode);
    expect(statusNode?.textContent).toContain("账号已批准");
    expect(statusNode?.textContent).toContain("操作已完成");

    // Trigger an error via invalid linked-user binding submit.
    const form = mounted.root.querySelector(
      '[data-form="prepare-linked-user"]',
    ) as HTMLFormElement | null;
    submit(mounted.window, form);
    await flushTasks();
    expect(mounted.root.querySelector('[data-live-region="alert"]')).toBe(alertNode);
    expect(alertNode?.textContent).toContain("请选择已加载的活跃普通账号");
    expect(mounted.root.querySelectorAll('[role="alert"]')).toHaveLength(1);

    // Filter rooms and verify polite live region announces updated result count.
    click(mounted.window, mounted.root.querySelector('[data-nav-view="rooms"]'));
    const roomLifecycle = mounted.root.querySelector(
      '[data-filter="room-lifecycle"]',
    ) as HTMLSelectElement | null;
    expect(roomLifecycle).not.toBeNull();
    if (roomLifecycle !== null) {
      roomLifecycle.value = "DELETED";
      roomLifecycle.dispatchEvent(
        new mounted.window.Event("change", { bubbles: true }) as unknown as Event,
      );
    }
    expect(mounted.root.querySelector('[data-live-region="status"]')).toBe(statusNode);
    expect(statusNode?.textContent).toContain("当前显示 1 个房间");

    // Filter users and verify polite live region announces updated result count.
    click(mounted.window, mounted.root.querySelector('[data-nav-view="users"]'));
    const userQuery = mounted.root.querySelector(
      '[data-filter="user-query"]',
    ) as HTMLInputElement | null;
    expect(userQuery).not.toBeNull();
    if (userQuery !== null) {
      userQuery.value = "active-alpha";
      userQuery.dispatchEvent(
        new mounted.window.Event("change", { bubbles: true }) as unknown as Event,
      );
    }
    expect(mounted.root.querySelector('[data-live-region="status"]')).toBe(statusNode);
    expect(statusNode?.textContent).toContain("当前显示 1 个账号");

    mounted.app.destroy();
  });

  it("marks sidebar and main inert while a drawer is open and traps Tab from dialog container or outside", async () => {
    const api = createApi({
      listUsers: vi.fn(async () => ({ users: [activeUserA, activeUserB] })),
      listRooms: vi.fn(async () => ({ rooms: [activeRoom] })),
      listRoomMembers: vi.fn(async () => ({ members: roomMembers })),
    });
    const mounted = await mountConsole(api);
    const sidebar = mounted.root.querySelector(".console-sidebar") as HTMLElement | null;
    const main = mounted.root.querySelector(".console-main") as HTMLElement | null;
    expect(sidebar?.hasAttribute("inert")).toBe(false);
    expect(main?.hasAttribute("inert")).toBe(false);

    click(mounted.window, queryButton(mounted.root, "open-room", activeRoom.roomId));
    await flushTasks();

    expect(sidebar?.hasAttribute("inert")).toBe(true);
    expect(sidebar?.getAttribute("aria-hidden")).toBe("true");
    expect(main?.hasAttribute("inert")).toBe(true);
    expect(main?.getAttribute("aria-hidden")).toBe("true");

    const dialog = mounted.root.querySelector('[data-region="drawer"]') as HTMLElement | null;
    const focusable = [
      ...(dialog?.querySelectorAll("button:not(:disabled), select:not(:disabled)") ?? []),
    ] as HTMLElement[];
    const first = focusable[0];
    const last = focusable.at(-1);
    expect(first).toBeDefined();
    expect(last).toBeDefined();

    // Focus sits on the dialog container (tabindex=-1): Tab -> first, Shift+Tab -> last.
    dialog?.focus();
    expect(mounted.window.document.activeElement).toBe(dialog);
    dialog?.dispatchEvent(
      new mounted.window.KeyboardEvent("keydown", {
        key: "Tab",
        bubbles: true,
        cancelable: true,
      }) as unknown as Event,
    );
    expect(mounted.window.document.activeElement).toBe(first);

    dialog?.focus();
    dialog?.dispatchEvent(
      new mounted.window.KeyboardEvent("keydown", {
        key: "Tab",
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }) as unknown as Event,
    );
    expect(mounted.window.document.activeElement).toBe(last);

    // Focus falls outside the drawer (e.g. document.body): Tab -> first, Shift+Tab -> last.
    mounted.window.document.body.focus();
    mounted.window.document.body.dispatchEvent(
      new mounted.window.KeyboardEvent("keydown", {
        key: "Tab",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(mounted.window.document.activeElement).toBe(first);

    mounted.window.document.body.focus();
    mounted.window.document.body.dispatchEvent(
      new mounted.window.KeyboardEvent("keydown", {
        key: "Tab",
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(mounted.window.document.activeElement).toBe(last);

    click(mounted.window, mounted.root.querySelector('[data-action="close-drawer"]'));
    await flushTasks();
    expect(sidebar?.hasAttribute("inert")).toBe(false);
    expect(sidebar?.hasAttribute("aria-hidden")).toBe(false);
    expect(main?.hasAttribute("inert")).toBe(false);
    expect(main?.hasAttribute("aria-hidden")).toBe(false);

    mounted.app.destroy();
  });

  it("moves focus deterministically without dropping to document.body across destructive and disappearing actions", async () => {
    const pending = [pendingUserA, pendingUserB];
    const createdGrant = {
      id: "grant-focus",
      note: "Focus test",
      keyTail: "12345678",
      status: "ACTIVE" as const,
      account: null,
      expiresAt: "2026-12-01T00:00:00.000Z",
      usedAt: null,
      revokedAt: null,
      createdAt: "2026-10-25T00:00:00.000Z",
    };
    const api = createApi({
      me: vi.fn(async () => principal(null)),
      listUsers: vi.fn(async (filters: { status?: string }) =>
        filters.status === "PENDING"
          ? { users: [...pending], total: pending.length }
          : { users: [activeUserA, ...pending], total: 1 + pending.length },
      ),
      approveUser: vi.fn(async (userId: string) => {
        const index = pending.findIndex((user) => user.id === userId);
        if (index !== -1) pending.splice(index, 1);
      }),
      listActivationGrants: vi.fn(async () => ({ grants: [] })),
      createActivationGrant: vi.fn(async () => ({
        activationKey: "sak_focus_test_key",
        grant: createdGrant,
      })),
    });
    const mounted = await mountConsole(api);

    // 1. prepare-room-action and cancel-confirmation inside drawer
    click(mounted.window, queryButton(mounted.root, "open-room", activeRoom.roomId));
    await flushTasks();
    const prepareDelete = mounted.root.querySelector(
      '[data-action="prepare-room-action"][data-room-action="soft-delete"]',
    ) as HTMLButtonElement | null;
    prepareDelete?.focus();
    click(mounted.window, prepareDelete);
    expect(mounted.window.document.activeElement).toBe(
      mounted.root.querySelector('[data-action="cancel-confirmation"]'),
    );

    const cancelConfirmation = mounted.root.querySelector(
      '[data-action="cancel-confirmation"]',
    ) as HTMLButtonElement | null;
    click(mounted.window, cancelConfirmation);
    expect(mounted.window.document.activeElement).toBe(
      mounted.root.querySelector('[data-action="close-drawer"]'),
    );
    click(mounted.window, mounted.root.querySelector('[data-action="close-drawer"]'));

    // 2. approve-user moves focus to next pending approve button, then approvals heading
    const firstApprove = queryButton(mounted.root, "approve-user", pendingUserA.id);
    firstApprove.focus();
    click(mounted.window, firstApprove);
    await flushTasks();
    await flushTasks();
    expect(mounted.window.document.activeElement).toBe(
      queryButton(mounted.root, "approve-user", pendingUserB.id),
    );

    const lastApprove = queryButton(mounted.root, "approve-user", pendingUserB.id);
    click(mounted.window, lastApprove);
    await flushTasks();
    await flushTasks();
    const approvalsHeading = mounted.root.querySelector('[data-heading="approvals"]');
    expect(approvalsHeading?.getAttribute("tabindex")).toBe("-1");
    expect(mounted.window.document.activeElement).toBe(approvalsHeading);

    // 3. prepare-linked-user moves focus to confirm-linked-user button
    const bindingForm = mounted.root.querySelector(
      '[data-form="prepare-linked-user"]',
    ) as HTMLFormElement | null;
    const bindingSelect = bindingForm?.querySelector(
      'select[name="linkedUserId"]',
    ) as HTMLSelectElement | null;
    if (bindingSelect !== null) {
      bindingSelect.value = activeUserA.id;
    }
    const prepareBindingButton = bindingForm?.querySelector(
      'button[type="submit"]',
    ) as HTMLButtonElement | null;
    prepareBindingButton?.focus();
    submit(mounted.window, bindingForm);
    expect(mounted.window.document.activeElement).toBe(
      mounted.root.querySelector('[data-action="confirm-linked-user"]'),
    );

    // 4. dismiss-activation-key moves focus to activation form submit button
    click(mounted.window, mounted.root.querySelector('[data-nav-view="activation-keys"]'));
    setInput(mounted.root, "note", "Focus test");
    submit(mounted.window, mounted.root.querySelector('[data-form="activation-grant"]'));
    await flushTasks();
    const dismissButton = mounted.root.querySelector(
      '[data-action="dismiss-activation-key"]',
    ) as HTMLButtonElement | null;
    dismissButton?.focus();
    click(mounted.window, dismissButton);
    expect(mounted.window.document.activeElement).toBe(
      mounted.root.querySelector('[data-form="activation-grant"] button[type="submit"]'),
    );

    mounted.app.destroy();
  });

  it("exposes aria-expanded and non-dangling aria-controls on view-devices buttons and collapses on repeat activation", async () => {
    const listUserDevices = vi.fn(async () => ({
      devices: [
        {
          deviceId: "device-alpha",
          activeSessionCount: 2,
          lastRotatedAt: "2026-10-01T00:00:00.000Z",
        },
      ],
    }));
    const api = createApi({
      listUsers: vi.fn(async () => ({ users: [activeUserA, activeUserB] })),
      listUserDevices,
    });
    const mounted = await mountConsole(api);

    click(mounted.window, mounted.root.querySelector('[data-nav-view="users"]'));
    let viewButton = queryButton(mounted.root, "view-devices", activeUserA.id);
    const expectedDetailId = `user-devices-${activeUserA.id}`;
    expect(viewButton.getAttribute("aria-expanded")).toBe("false");
    expect(viewButton.getAttribute("aria-controls")).toBeNull();
    expect(mounted.root.querySelector(`#${expectedDetailId}`)).toBeNull();

    viewButton.focus();
    click(mounted.window, viewButton);
    await flushTasks();

    viewButton = queryButton(mounted.root, "view-devices", activeUserA.id);
    expect(viewButton.getAttribute("aria-expanded")).toBe("true");
    expect(viewButton.getAttribute("aria-controls")).toBe(expectedDetailId);
    expect(mounted.root.querySelector(`#${expectedDetailId}`)?.textContent).toContain(
      "device-alpha",
    );
    expect(mounted.window.document.activeElement).toBe(viewButton);
    expect(listUserDevices).toHaveBeenCalledTimes(1);

    // Second click collapses the detail row without refetching and removes aria-controls.
    click(mounted.window, viewButton);
    await flushTasks();
    viewButton = queryButton(mounted.root, "view-devices", activeUserA.id);
    expect(mounted.app.getState().selectedUserId).toBeNull();
    expect(viewButton.getAttribute("aria-expanded")).toBe("false");
    expect(viewButton.getAttribute("aria-controls")).toBeNull();
    expect(mounted.root.querySelector(`#${expectedDetailId}`)).toBeNull();
    expect(mounted.window.document.activeElement).toBe(viewButton);
    expect(listUserDevices).toHaveBeenCalledTimes(1);

    mounted.app.destroy();
  });

  it("clears inert and aria-hidden if closing a drawer encounters a render error", async () => {
    const api = createApi({
      listUsers: vi.fn(async () => ({ users: [activeUserA, activeUserB] })),
      listRooms: vi.fn(async () => ({ rooms: [activeRoom] })),
      listRoomMembers: vi.fn(async () => ({ members: roomMembers })),
    });
    const mounted = await mountConsole(api);
    const sidebar = mounted.root.querySelector(".console-sidebar") as unknown as HTMLElement;
    const main = mounted.root.querySelector(".console-main") as unknown as HTMLElement;
    const content = mounted.root.querySelector(".console-content") as unknown as HTMLElement;

    click(mounted.window, queryButton(mounted.root, "open-room", activeRoom.roomId));
    await flushTasks();
    expect(sidebar.hasAttribute("inert")).toBe(true);
    expect(main.hasAttribute("inert")).toBe(true);

    // Force an exception mid-render when closing the drawer.
    let renderError: unknown = null;
    const onWindowError = (event: unknown) => {
      const errorEvent = event as { preventDefault: () => void; error: unknown };
      errorEvent.preventDefault();
      renderError = errorEvent.error;
    };
    mounted.window.addEventListener("error", onWindowError);
    const replaceSpy = vi.spyOn(content, "replaceChildren").mockImplementationOnce(() => {
      throw new Error("Simulated content render failure");
    });
    mounted.window.document.dispatchEvent(
      new mounted.window.KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
    replaceSpy.mockRestore();
    mounted.window.removeEventListener("error", onWindowError);

    expect(renderError).toBeInstanceOf(Error);
    expect((renderError as Error).message).toBe("Simulated content render failure");
    expect(mounted.app.getState().drawer).toBeNull();
    expect(mounted.root.querySelector('[data-region="drawer"]')).toBeNull();
    expect(sidebar.hasAttribute("inert")).toBe(false);
    expect(sidebar.hasAttribute("aria-hidden")).toBe(false);
    expect(main.hasAttribute("inert")).toBe(false);
    expect(main.hasAttribute("aria-hidden")).toBe(false);

    mounted.app.destroy();
  });

  it("traps Tab and Shift+Tab when focus is on a tabindex=-1 descendant inside the drawer", async () => {
    const api = createApi({
      listUsers: vi.fn(async () => ({ users: [activeUserA, activeUserB] })),
      listRooms: vi.fn(async () => ({ rooms: [activeRoom] })),
      listRoomMembers: vi.fn(async () => ({ members: roomMembers })),
    });
    const mounted = await mountConsole(api);

    click(mounted.window, queryButton(mounted.root, "open-room", activeRoom.roomId));
    await flushTasks();
    click(
      mounted.window,
      mounted.root.querySelector(
        '[data-action="prepare-room-action"][data-room-action="soft-delete"]',
      ),
    );

    const dialog = mounted.root.querySelector('[data-region="drawer"]') as unknown as HTMLElement;
    const confirmationTitle = dialog.querySelector(".confirmation-title") as HTMLElement;
    const focusable = [
      ...dialog.querySelectorAll("button:not(:disabled), select:not(:disabled)"),
    ] as HTMLElement[];
    const first = focusable[0];
    const last = focusable.at(-1);

    confirmationTitle.focus();
    expect(mounted.window.document.activeElement).toBe(confirmationTitle);
    confirmationTitle.dispatchEvent(
      new mounted.window.KeyboardEvent("keydown", {
        key: "Tab",
        bubbles: true,
        cancelable: true,
      }) as unknown as Event,
    );
    expect(mounted.window.document.activeElement).toBe(first);

    confirmationTitle.focus();
    confirmationTitle.dispatchEvent(
      new mounted.window.KeyboardEvent("keydown", {
        key: "Tab",
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }) as unknown as Event,
    );
    expect(mounted.window.document.activeElement).toBe(last);

    mounted.app.destroy();
  });

  it("handles special-character user IDs and skips disabled first matches during focus restoration", async () => {
    const specialUser = {
      ...pendingUserB,
      id: 'user-"[special]\\id',
      username: "pending-special",
    };
    const pending = [pendingUserA, specialUser];
    const api = createApi({
      listUsers: vi.fn(async (filters: { status?: string }) =>
        filters.status === "PENDING"
          ? { users: [...pending], total: pending.length }
          : { users: [activeUserA, ...pending], total: 1 + pending.length },
      ),
      approveUser: vi.fn(async (userId: string) => {
        const index = pending.findIndex((user) => user.id === userId);
        if (index !== -1) pending.splice(index, 1);
      }),
    });
    const mounted = await mountConsole(api);

    // Approve pendingUserA; focus must move to specialUser without throwing a selector SyntaxError.
    click(mounted.window, queryButton(mounted.root, "approve-user", pendingUserA.id));
    await flushTasks();
    await flushTasks();
    const specialButton = [...mounted.root.querySelectorAll('[data-action="approve-user"]')].find(
      (element) => element.getAttribute("data-user-id") === specialUser.id,
    );
    expect(specialButton).toBeDefined();
    expect(mounted.window.document.activeElement).toBe(specialButton);

    // Simulate a disabled first candidate matching `[data-action="open-room"]` during drawer-return.
    click(mounted.window, mounted.root.querySelector('[data-nav-view="rooms"]'));
    click(mounted.window, queryButton(mounted.root, "open-room", activeRoom.roomId));
    await flushTasks();
    mounted.app.getState().drawerReturnFocus = {
      tagName: "BUTTON",
      attributes: { "data-action": "open-room", "data-room-id": "removed-room" },
    };
    const disabledDummy = mounted.window.document.createElement("button");
    disabledDummy.setAttribute("data-action", "open-room");
    disabledDummy.disabled = true;
    mounted.root.querySelector(".console-banners")?.prepend(disabledDummy);

    click(mounted.window, mounted.root.querySelector('[data-action="close-drawer"]'));
    expect(mounted.window.document.activeElement).toBe(
      queryButton(mounted.root, "open-room", activeRoom.roomId),
    );

    mounted.app.destroy();
  });

  it("rebuilds detached child containers, resets live-region cache, and merges filter announcements with notices", async () => {
    const api = createApi({
      listUsers: vi.fn(async () => ({ users: [activeUserA, activeUserB] })),
      listRooms: vi.fn(async () => ({
        rooms: [
          activeRoom,
          {
            ...activeRoom,
            roomId: "room-deleted",
            name: "已归档房间",
            lifecycle: "DELETED" as const,
            quotaClass: "ORDINARY" as const,
          },
        ],
      })),
    });
    const mounted = await mountConsole(api);

    // Navigate to rooms, establish an active notice, then detach child status live region and drawerSlot.
    click(mounted.window, mounted.root.querySelector('[data-nav-view="rooms"]'));
    mounted.app.getState().notice = "已保存更改";
    const roomQuery = mounted.root.querySelector(
      '[data-filter="room-query"]',
    ) as unknown as HTMLInputElement;
    roomQuery.value = "";
    roomQuery.dispatchEvent(
      new mounted.window.Event("change", { bubbles: true }) as unknown as Event,
    );
    expect(mounted.root.querySelector('[data-live-region="status"]')?.textContent).toBe(
      "已保存更改",
    );

    // Detaching child status live region and drawerSlot must rebuild both and reset live-region cache.
    mounted.root.querySelector('[data-live-region="status"]')?.remove();
    mounted.root.querySelector('[data-region="drawer-slot"]')?.remove();
    const roomQueryAfter = mounted.root.querySelector(
      '[data-filter="room-query"]',
    ) as unknown as HTMLInputElement;
    roomQueryAfter.dispatchEvent(
      new mounted.window.Event("change", { bubbles: true }) as unknown as Event,
    );
    const rebuiltStatus = mounted.root.querySelector('[data-live-region="status"]');
    expect(rebuiltStatus?.textContent).toContain("已保存更改");
    expect(mounted.root.querySelector('[data-region="drawer-slot"]')).not.toBeNull();

    // Changing state.notice on the same render as a filter change must merge both announcements.
    mounted.app.getState().notice = "筛选已更新";
    const roomLifecycle = mounted.root.querySelector(
      '[data-filter="room-lifecycle"]',
    ) as unknown as HTMLSelectElement;
    roomLifecycle.value = "DELETED";
    roomLifecycle.dispatchEvent(
      new mounted.window.Event("change", { bubbles: true }) as unknown as Event,
    );
    expect(rebuiltStatus?.textContent).toContain("筛选已更新");
    expect(rebuiltStatus?.textContent).toContain("当前显示 1 个房间");

    mounted.app.destroy();
  });
});
