import { createHmac, randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { isInitializeRequest, isJSONRPCRequest, type RequestId } from "@modelcontextprotocol/sdk/types.js";
import type { McpCheck, McpClientKind, McpGatewayState, McpServerSpec } from "@amo-studio/protocol";
import type { CredentialStore } from "../../runtime/credentials.js";
import { mcpFetch } from "./network.js";
import { McpOAuth } from "./oauth.js";

export function clientAuth(name: string, spec: McpServerSpec) {
  if (/^figma(?:$|[-_ ])/i.test(name)) return true;
  try { return /(^|\.)figma\.com\.?$/i.test(new URL(spec.url ?? "").hostname); }
  catch { return false; }
}

type Grant = { id: string; runtime: McpClientKind; token: string; spec: McpServerSpec; cwd?: string };
type Link = { grant: Grant; down: StreamableHTTPServerTransport; close(): void; touch(): void };
const checked = (status: McpCheck["status"], detail: string): McpCheck => ({ status, detail, at: new Date().toISOString() });

// Never send exception text from a remote server (possibly its URL, headers, stderr, or an OAuth response) to clients.
function failure(error: unknown): McpCheck {
  const e = error as { cause?: { code?: string }; code?: string | number; name?: string };
  const code = e?.cause?.code ?? e?.code;
  if (code === 401 || code === 403) return checked("needs-auth", "服务拒绝访问（" + code + "），请检查授权、密钥和账号权限。");
  if (code === "ENOENT") return checked("failed", "未找到 MCP 程序或工作目录。");
  if (code === "EHOSTUNREACH" || code === "EACCES" || code === "EPERM") return checked("failed", "后台无法访问目标，请检查本地网络权限、内网连接和 VPN。");
  if (code === "ECONNREFUSED") return checked("failed", "目标拒绝连接，请检查服务和端口。");
  if (code === "ENOTFOUND") return checked("failed", "后台无法解析服务地址。");
  if (typeof code === "string" && /^(ERR_TLS_|CERT_|UNABLE_TO_VERIFY_|UNABLE_TO_GET_ISSUER_|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT)/.test(code)) return checked("failed", "HTTPS 证书验证失败，请检查域名、证书和系统时间。");
  if (code === "ETIMEDOUT" || code === "UND_ERR_CONNECT_TIMEOUT" || code === -32001 || e?.name === "TimeoutError") return checked("failed", "MCP 响应超时。");
  return checked("failed", "MCP 连接或协议请求失败，请检查服务配置。");
}

export class McpGateway {
  origin = "";
  private seed = randomBytes(32);

  bind(origin: string, hostToken: string) {
    this.origin = origin;
    // An adopted Codex app-server keeps its headers across a Host restart.
    this.seed = createHmac("sha256", hostToken).update("amo.gateway.v1").digest();
  }
  readonly oauth: McpOAuth;
  private readonly grants = new Map<string, Grant>();
  private readonly links = new Map<string, Link>();
  private readonly results = new Map<string, McpGatewayState["checks"]>();

  constructor(store: () => CredentialStore | null, private readonly changed: () => void) {
    this.oauth = new McpOAuth(store, () => this.origin);
  }

  state(id: string): McpGatewayState {
    return { checks: { ...this.results.get(id) } };
  }

  // The local bearer only opens this one server. No Host REST token or upstream credential in a launcher.
  route(id: string, runtime: McpClientKind, spec: McpServerSpec, cwd?: string): McpServerSpec {
    const scope = spec.type === "stdio" ? cwd : undefined;
    const key = runtime === "probe" ? randomUUID() : JSON.stringify([id, runtime, scope]);
    let grant = this.grants.get(key);
    if (grant && JSON.stringify(grant.spec) !== JSON.stringify(spec)) {
      this.revoke(grant);
      grant = undefined;
    }
    if (!grant) {
      grant = { id, runtime, spec, cwd: scope, token: runtime === "codex" ? createHmac("sha256", this.seed).update(JSON.stringify([key, spec])).digest("hex") : randomBytes(32).toString("hex") };
      this.grants.set(key, grant);
    }
    return { type: "http", url: this.origin + "/mcp/gateway/" + encodeURIComponent(id), headers: { Authorization: "Bearer " + grant.token } };
  }

  // A new OAuth grant must cause clients whose first handshake failed to retry on their next launch.
  credentialsChanged(id: string) {
    for (const g of this.grants.values()) if (g.id === id && g.runtime !== "codex") this.revoke(g);
    this.results.delete(id);
  }

  private revoke(grant: Grant) {
    for (const [key, value] of this.grants) if (value === grant) this.grants.delete(key);
    for (const link of this.links.values()) if (link.grant === grant) link.close();
  }

  invalidateExternal() {
    for (const grant of this.grants.values()) if (grant.id.startsWith("external-")) this.revoke(grant);
  }

  invalidate(id?: string) {
    for (const grant of this.grants.values()) if (!id || grant.id === id) this.revoke(grant);
    if (id) this.results.delete(id);
    else this.results.clear();
  }

  private report(grant: Grant, result: McpCheck) {
    if (grant.id.startsWith("external-") || ![...this.grants.values()].includes(grant)) return;
    const checks = this.results.get(grant.id) ?? {};
    const prev = checks[grant.runtime];
    checks[grant.runtime] = result;
    this.results.set(grant.id, checks);
    if (prev?.status !== result.status || prev.detail !== result.detail) this.changed();
  }

  private upstream(grant: Grant): Transport {
    const { spec, id } = grant;
    if (spec.type === "stdio") return new StdioClientTransport({ command: spec.command!, args: spec.args, env: spec.env, cwd: grant.cwd, stderr: "ignore" });
    const url = new URL(spec.url!);
    if (!["http:", "https:"].includes(url.protocol) || url.origin === this.origin) throw new Error("MCP 地址无效");
    const options = {
      requestInit: { headers: spec.headers },
      fetch: async (input: string | URL, init?: RequestInit) => {
        if (new URL(input).origin !== url.origin) throw new Error("MCP 地址已变化");
        const headers = new Headers(init?.headers);
        const bearer = !headers.has("authorization") && !id.startsWith("external-") ? this.oauth.token(id, url.href) : undefined;
        if (bearer) headers.set("authorization", "Bearer " + bearer);
        const request = id.startsWith("mcp-") ? mcpFetch : fetch;
        const response = await request(input, { ...init, headers, redirect: "manual" });
        if (response.status !== 401 || !bearer) return response;
        await this.oauth.refresh(id, url.href, bearer);
        const next = this.oauth.token(id, url.href);
        if (!next || next === bearer) return response;
        await response.body?.cancel();
        headers.set("authorization", "Bearer " + next);
        return request(input, { ...init, headers, redirect: "manual" });
      },
    };
    return spec.type === "http" ? new StreamableHTTPClientTransport(url, options) : new SSEClientTransport(url, options);
  }

  // A transport pair per MCP session preserves server state, client capabilities, prompts, resources and notifications.
  // Connections share the credential store, never a stdio process, request ids or workflow context.
  private create(grant: Grant): Link {
    const up = this.upstream(grant);
    const session = randomUUID();
    const down = new StreamableHTTPServerTransport({ sessionIdGenerator: () => session });
    const pending = new Map<RequestId, string>();
    let closed = false;
    let timer: NodeJS.Timeout;
    const close = () => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      this.links.delete(session);
      void down.close().catch(() => {});
      if (up instanceof StreamableHTTPClientTransport && up.sessionId) {
        void Promise.race([up.terminateSession(), new Promise((r) => setTimeout(r, 1500).unref())]).catch(() => {}).finally(() => up.close().catch(() => {}));
      } else void up.close().catch(() => {});
    };
    const touch = (timeout = 2 * 60 * 60_000) => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (pending.size) this.report(grant, checked("failed", "服务响应超时。"));
        close();
      }, timeout);
      timer.unref();
    };
    const link = { grant, down, close, touch };
    this.links.set(session, link);
    touch(30_000);
    down.onclose = close;
    up.onclose = () => {
      if (!closed && pending.size) this.report(grant, checked("failed", "服务在应答前断开。"));
      close();
    };
    up.onmessage = (message) => {
      if (closed) return;
      if (!("method" in message) && message.id != null) {
        const method = pending.get(message.id);
        pending.delete(message.id);
        if ("result" in message) {
          if (method === "initialize" && typeof message.result.protocolVersion === "string") {
            up.setProtocolVersion?.(message.result.protocolVersion);
            touch();
          }
          if (method === "tools/list" && Array.isArray(message.result.tools)) this.report(grant, checked("connected", "已获取 " + message.result.tools.length + " 个工具"));
          if (method === "tools/call") this.report(grant, message.result.isError ? checked("failed", "工具返回错误，请在会话中查看详情。") : checked("connected", "工具调用成功"));
        } else if (method === "initialize" || method === "tools/list" || method === "tools/call") this.report(grant, checked("failed", "服务拒绝 MCP 请求，请在会话中查看详情。"));
      }
      void down.send(message).catch(() => {});
    };
    // The local HTTP transport accepts notifications immediately. Wait for the remote
    // initialized POST before the first tool request, while leaving ordinary requests concurrent.
    let initialized: Promise<void> | undefined;
    down.onmessage = (message) => {
      if (closed) return;
      if (isJSONRPCRequest(message)) pending.set(message.id, message.method);
      const forward = async () => {
        if (isInitializeRequest(message)) await up.start();
        else if (initialized && isJSONRPCRequest(message)) await initialized;
        if (!closed) await up.send(message);
      };
      const sending = forward();
      if ("method" in message && message.method === "notifications/initialized") initialized = sending;
      void sending.catch((err) => {
        if (closed) return;
        const result = failure(err);
        this.report(grant, result);
        if (isJSONRPCRequest(message)) {
          pending.delete(message.id);
          void down.send({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: result.detail } }).catch(close);
        }
      });
    };
    return link;
  }

  async handle(id: string, req: IncomingMessage, res: ServerResponse, body: () => Promise<unknown>) {
    const grant = [...this.grants.values()].find((g) => g.id === id && req.headers.authorization === "Bearer " + g.token);
    if (!grant || req.headers.origin || req.headers.host !== new URL(this.origin).host) return res.writeHead(403).end();
    const session = req.headers["mcp-session-id"];
    const data = req.method === "POST" ? await body() : undefined;
    if (![...this.grants.values()].includes(grant)) return res.writeHead(403).end();
    let link = typeof session === "string" ? this.links.get(session) : undefined;
    if (session === undefined && isInitializeRequest(data)) {
      if (this.links.size >= 512) return res.writeHead(503).end();
      try {
        link = this.create(grant);
        await link.down.start();
      } catch (err) {
        this.report(grant, failure(err));
        return res.writeHead(502).end();
      }
    } else if (link?.grant === grant) link.touch();
    if (!link || link.grant !== grant) return res.writeHead(404).end();
    await link.down.handleRequest(req, res, data);
  }

  async check(id: string, spec: McpServerSpec, cwd?: string): Promise<McpCheck> {
    const local = this.route(id, "probe", spec, cwd);
    const grant = [...this.grants.values()].find((g) => local.headers?.Authorization === "Bearer " + g.token)!;
    const transport = new StreamableHTTPClientTransport(new URL(local.url!), { requestInit: { headers: local.headers } });
    const client = new Client({ name: "amo-studio", version: "1" });
    const signal = AbortSignal.timeout(15_000);
    const last = this.results.get(id)?.probe;
    try {
      await client.connect(transport, { signal });
      let count = 0;
      let cursor: string | undefined;
      const seen = new Set<string>();
      do {
        const page = await client.listTools({ cursor }, { signal });
        count += page.tools.length;
        cursor = page.nextCursor;
        if (cursor && seen.has(cursor)) throw new Error("工具列表分页异常");
        if (cursor) seen.add(cursor);
      } while (cursor);
      const result = checked("connected", "后台握手成功，共 " + count + " 个工具");
      this.report(grant, result);
      return result;
    } catch (err) {
      const current = this.results.get(id)?.probe;
      if (current && current !== last && current.status !== "connected") return current;
      const result = failure(signal.aborted ? signal.reason : err);
      this.report(grant, result);
      return result;
    } finally {
      if (transport.sessionId) await transport.terminateSession().catch(() => {});
      await client.close().catch(() => {});
      this.revoke(grant);
    }
  }
}
