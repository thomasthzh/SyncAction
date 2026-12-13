import type { SlimAccount, SlimRoomSummary } from "../shared/types.js";

export interface AuthResponse {
  accessToken: string;
  refreshToken: string;
  account: SlimAccount;
}

export interface ServerMeta {
  serverId: string;
  protocolVersion: string;
  termsVersion?: string;
}

export class SlimApiError extends Error {
  public readonly status: number;
  public readonly code: string;

  public constructor(status: number, code: string, message?: string) {
    super(message ?? code);
    this.status = status;
    this.code = code;
  }
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/**
 * Enforces TLS for all non-loopback server origins so passwords and bearer tokens
 * are never transmitted in cleartext over remote HTTP.
 */
export function assertSafeServerOrigin(rawOrigin: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawOrigin.trim());
  } catch {
    throw new Error("服务器地址格式无效");
  }
  const isHttps = parsed.protocol === "https:";
  const isLoopbackHttp =
    parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  if (!isHttps && !isLoopbackHttp) {
    throw new Error("远端服务器必须使用 HTTPS（仅 localhost / 127.0.0.1 允许 HTTP）");
  }
  return parsed.origin;
}

export class SlimApiClient {
  readonly #origin: string;

  public constructor(origin: string) {
    this.#origin = assertSafeServerOrigin(origin);
  }

  public get origin(): string {
    return this.#origin;
  }

  public async getMeta(): Promise<ServerMeta> {
    return this.#request<ServerMeta>("GET", "/v1/meta");
  }

  public async loginWithPassword(input: {
    username: string;
    password: string;
    deviceId: string;
  }): Promise<AuthResponse> {
    return this.#request<AuthResponse>("POST", "/v1/auth/login", { body: input });
  }

  public async loginWithKey(input: {
    activationKey: string;
    deviceId: string;
  }): Promise<AuthResponse> {
    return this.#request<AuthResponse>("POST", "/v1/auth/key-login", { body: input });
  }

  public async refreshSession(refreshToken: string): Promise<AuthResponse> {
    return this.#request<AuthResponse>("POST", "/v1/auth/refresh", {
      body: { refreshToken },
    });
  }

  /**
   * Matches apps/server/src/auth-routes.ts: POST /v1/auth/logout requires JSON `{ refreshToken }`.
   */
  public async logout(refreshToken: string): Promise<boolean> {
    try {
      await this.#request<void>("POST", "/v1/auth/logout", {
        body: { refreshToken },
        expectNoContent: true,
      });
      return true;
    } catch {
      return false;
    }
  }

  public async listRooms(accessToken: string): Promise<SlimRoomSummary[]> {
    const res = await this.#request<{ rooms: SlimRoomSummary[] }>("GET", "/v1/rooms", {
      accessToken,
    });
    return Array.isArray(res.rooms) ? res.rooms : [];
  }

  public async createRoom(accessToken: string, name: string): Promise<SlimRoomSummary> {
    return this.#request<SlimRoomSummary>("POST", "/v1/rooms", {
      accessToken,
      body: { name },
    });
  }

  public async joinPublicRoom(accessToken: string, roomId: string): Promise<unknown> {
    return this.#request<unknown>("POST", `/v1/rooms/${encodeURIComponent(roomId)}/join`, {
      accessToken,
    });
  }

  async #request<T>(
    method: string,
    path: string,
    options: { accessToken?: string; body?: unknown; expectNoContent?: boolean } = {},
  ): Promise<T> {
    const headers: Record<string, string> = {};
    if (options.accessToken !== undefined) {
      headers.Authorization = `Bearer ${options.accessToken}`;
    }
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    const response = await fetch(`${this.#origin}${path}`, {
      method,
      headers,
      redirect: "error",
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    });

    if (response.status === 204) {
      if (options.expectNoContent) return undefined as T;
      throw new SlimApiError(204, "UNEXPECTED_NO_CONTENT");
    }

    const text = await response.text();
    let payload: Record<string, unknown>;
    if (text.length === 0) {
      if (response.ok && options.expectNoContent) {
        return undefined as T;
      }
      if (response.ok) {
        throw new SlimApiError(response.status, "EMPTY_JSON_RESPONSE");
      }
      payload = {};
    } else {
      try {
        const parsed: unknown = JSON.parse(text);
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          throw new SlimApiError(response.status, "INVALID_JSON_RESPONSE");
        }
        payload = parsed as Record<string, unknown>;
      } catch (err) {
        if (err instanceof SlimApiError) throw err;
        throw new SlimApiError(response.status, "INVALID_JSON_RESPONSE");
      }
    }

    if (!response.ok) {
      const code =
        typeof payload.code === "string"
          ? payload.code
          : typeof payload.error === "string"
            ? payload.error
            : `HTTP_${response.status}`;
      const msg = typeof payload.message === "string" ? payload.message : code;
      throw new SlimApiError(response.status, code, msg);
    }
    return payload as T;
  }
}
