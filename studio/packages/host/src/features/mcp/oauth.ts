import { randomBytes, createHash } from "node:crypto";
import { auth, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientInformationMixed, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { CredentialStore } from "../../runtime/credentials.js";
import { mcpFetch } from "./network.js";
import { HostError } from "../../core/shared.js";

// A single AMO account on this computer. Browser login is started only by a local settings action.
// Neither the callback state nor the PKCE verifier goes into the AI process, config or logs.
export const callbackPath = "/mcp/oauth/callback";
type Pending = { id: string; server: string; provider: OAuthClientProvider; expires: number };
type Saved = { server: string; client?: OAuthClientInformationMixed; tokens?: OAuthTokens };
const key = (id: string) => "mcp-oauth-" + createHash("sha256").update(id).digest("hex").slice(0, 40);
const secure = (url: URL) => !url.username && !url.password && (url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)));
const safeFetch = (input: string | URL, init?: RequestInit) => {
  if (!secure(new URL(input))) throw new Error("OAuth 需要 HTTPS");
  return mcpFetch(input, { ...init, redirect: "error", signal: AbortSignal.timeout(12_000) });
};

export class McpOAuth {
  private readonly pending = new Map<string, Pending>();
  private readonly cached = new Map<string, Saved | null>();
  private readonly refreshing = new Map<string, Promise<void>>();
  private readonly generation = new Map<string, number>();

  constructor(private readonly store: () => CredentialStore | null, private readonly origin: () => string) {}

  private read(id: string) {
    if (!this.cached.has(id)) {
      const raw = this.store()?.read(key(id));
      this.cached.set(id, raw ? JSON.parse(raw) as Saved : null);
    }
    return this.cached.get(id);
  }

  token(id: string, server: string) {
    const saved = this.read(id);
    return saved?.server === server ? saved.tokens?.access_token : undefined;
  }

  clear(id: string) {
    if (this.read(id)) this.store()?.remove(key(id));
    this.cached.delete(id);
    this.cancel(id);
  }

  private cancel(id: string) {
    this.generation.set(id, (this.generation.get(id) ?? 0) + 1);
    this.refreshing.delete(id);
    for (const [state, flow] of this.pending) if (flow.id === id) this.pending.delete(state);
  }

  private provider(id: string, url: string, redirect?: (url: URL) => void): OAuthClientProvider {
    const generation = this.generation.get(id);
    // Keep the previous login intact until the browser flow has actually yielded new tokens.
    const saved = redirect ? undefined : this.read(id);
    const data: Saved = saved?.server === url ? { ...saved } : { server: url };
    const save = () => {
      if (redirect && !data.tokens) return;
      const vault = this.store();
      if (!vault || this.generation.get(id) !== generation) throw new Error("授权已取消");
      vault.write(key(id), JSON.stringify(data));
      this.cached.set(id, { ...data });
    };
    const redirectUrl = this.origin() + callbackPath;
    const state = randomBytes(32).toString("hex");
    let verifier = "";
    return {
      redirectUrl,
      clientMetadata: { client_name: "AMO Studio", redirect_uris: [redirectUrl], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" },
      state: () => state,
      clientInformation: () => data.client,
      saveClientInformation: (client) => { data.client = client; save(); },
      tokens: () => data.tokens,
      saveTokens: (tokens) => { data.tokens = tokens; save(); },
      saveCodeVerifier: (code) => { verifier = code; },
      codeVerifier: () => verifier,
      redirectToAuthorization: (target) => {
        if (!redirect || !secure(target) || target.searchParams.get("state") !== state || this.generation.get(id) !== generation) throw new Error("需要重新授权");
        redirect(target);
      },
      invalidateCredentials: (scope) => {
        if (scope === "client" || scope === "all") delete data.client;
        if (scope === "tokens" || scope === "all") delete data.tokens;
        if (scope === "verifier" || scope === "all") verifier = "";
        save();
      },
    };
  }

  async begin(id: string, server: string) {
    if (!secure(new URL(server)) || !this.store()) throw new HostError("bad_request", "OAuth 需要 HTTPS 或本机地址，以及可用的系统凭据存储。");
    this.cancel(id);
    let url = "";
    const provider = this.provider(id, server, (target) => {
      url = target.href;
      this.pending.set(target.searchParams.get("state")!, { id, server, provider, expires: Date.now() + 300_000 });
    });
    try {
      await auth(provider, { serverUrl: server, fetchFn: safeFetch });
    } catch {
      throw new HostError("bad_request", "无法开始授权。请确认服务器支持 OAuth 动态注册，或在编辑中填写服务提供的认证请求头。");
    }
    if (!url) throw new HostError("bad_request", "服务没有提供登录地址。");
    return { url };
  }

  async finish(query: URLSearchParams) {
    const state = query.get("state") ?? "";
    const flow = this.pending.get(state);
    this.pending.delete(state);
    const code = query.get("code");
    if (!flow || flow.expires <= Date.now() || !code) return;
    const result = await auth(flow.provider, { serverUrl: flow.server, authorizationCode: code, fetchFn: safeFetch });
    return result === "AUTHORIZED" ? flow.id : undefined;
  }

  async refresh(id: string, server: string, previous: string) {
    if (this.token(id, server) !== previous || !this.read(id)?.tokens?.refresh_token) return;
    let active = this.refreshing.get(id);
    if (!active) {
      active = auth(this.provider(id, server), { serverUrl: server, fetchFn: safeFetch }).then(() => {}, () => {});
      this.refreshing.set(id, active);
      void active.finally(() => { if (this.refreshing.get(id) === active) this.refreshing.delete(id); });
    }
    await active;
  }
}
