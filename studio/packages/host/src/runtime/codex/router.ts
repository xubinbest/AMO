import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import { request as secureRequest } from "node:https";
import type { CodexRoute, RouteStatus } from "@amo-studio/protocol";
import { listenInStudioRange } from "../../net.js";
import type { ChannelRegistryOptions } from "../channels.js";
import type { CodexRpcClient } from "./rpc-client.js";

type Member = { baseUrl: string; key: string | null };
type Health = { failures: number; retryAt: number; probing: boolean; error?: string };
type Snapshot = Pick<CodexRoute, "failover" | "timeoutSeconds"> & { lines: { id: string; member?: Member; health: Health }[] };
type ActiveTurn = { id: string; route: Snapshot };
const healthKey = "codexRouteHealth";
const fresh = (): Health => ({ failures: 0, retryAt: 0, probing: false });
const limit = 64 * 1024 * 1024;

// Inspect complete SSE events, never the model's text or the boundaries of HTTP chunks.
// Keep forwarding the original bytes, including comments and split UTF-8 characters.
class ResponseEvents {
  private decoder = new TextDecoder();
  private rest = "";
  started = false;
  ended = false;
  fault?: { reason: string; delay: number };

  push(chunk: Buffer) {
    if (this.ended) return;
    const text = this.decoder.decode(chunk, { stream: true });
    this.rest += text;
    // Large tool arguments or image data can span many chunks without a line break.
    if (!text.includes("\n")) {
      if (this.rest.length > limit) throw new Error("invalid SSE");
      return;
    }
    const frames = this.rest.split(/\r?\n\r?\n/);
    this.rest = frames.pop()!;
    if (this.rest.length > limit) throw new Error("invalid SSE");
    for (const frame of frames) {
      const lines = frame.split(/\r?\n/);
      const name = lines.find((line) => line.startsWith("event:"))?.slice(6).trim();
      const data = lines.filter((line) => line.startsWith("data:")).map((line) => line.slice(5)).join("\n").trim();
      if (!data || name === "ping") continue;
      const event = data === "[DONE]" ? { type: "response.completed" } : JSON.parse(data);
      const type = event.type ?? name;
      if (type === "ping") continue;
      if (type === "error" || type === "response.failed" || name === "error" || name === "response.failed") {
        const error = event.error ?? event.response?.error ?? event;
        const codes = [error.code, error.type];
        if (codes.includes("rate_limit_exceeded") || codes.includes("insufficient_quota")) this.fault = { reason: "上游限流或额度不足", delay: 60000 };
        else if (codes.includes("server_error") || codes.includes("overloaded_error")) this.fault = { reason: "上游服务异常", delay: 0 };
        this.ended = true;
        // Even within one chunk, only a fault before the first real event allows a retry.
        if (!this.fault) this.started = true;
        return;
      }
      this.started = true;
      if (type === "response.completed" || type === "response.incomplete") {
        this.ended = true;
        return;
      }
    }
  }
}

function reject(res: ServerResponse, code: number, message: string) {
  if (res.headersSent) return res.destroy();
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: { message } }));
}

function upstream(member: Member, path: string, body: Buffer, req: IncomingMessage, signal: AbortSignal) {
  const url = new URL(member.baseUrl);
  url.pathname = url.pathname.replace(/\/+$/, "") + path;
  const headers: Record<string, string> = { authorization: `Bearer ${member.key}`, "content-length": String(body.length) };
  for (const name of ["content-type", "content-encoding", "accept", "user-agent", "originator", "session_id", "conversation_id", "openai-beta", "x-client-request-id"]) {
    const value = req.headers[name];
    if (typeof value === "string") headers[name] = value;
  }
  return new Promise<IncomingMessage>((resolve, fail) => {
    const out = (url.protocol === "https:" ? secureRequest : request)(url, { method: "POST", headers, signal }, resolve);
    const connect = setTimeout(() => out.destroy(new Error("connect")), 5000);
    out.once("socket", (socket) => {
      if (!socket.connecting) clearTimeout(connect);
      else socket.once(url.protocol === "https:" ? "secureConnect" : "connect", () => clearTimeout(connect));
    });
    out.once("close", () => clearTimeout(connect));
    out.once("error", fail);
    out.end(body);
  });
}

/** One loopback listener per Host, lazy; each group has a separate, process-local grant. */
export class CodexRouter {
  private server = createServer((req, res) => {
    void this.handle(req, res).catch(() => reject(res, 502, "路由请求失败"));
  });
  private port?: Promise<number>;
  private grants = new Map<string, string>();
  private health = new Map<string, Health>();
  private last = new Map<string, string>();
  private turns = new Map<string, Map<string, ActiveTurn>>();
  private saved = "[]";

  constructor(private route: (id: string) => CodexRoute | undefined, private member: (id: string) => Member | undefined, private now = Date.now, private kv?: ChannelRegistryOptions["kv"]) {
    try {
      const raw = kv?.getKv(healthKey)?.value;
      if (!raw) return;
      const rows = JSON.parse(raw);
      if (!Array.isArray(rows)) return;
      this.saved = raw;
      for (const row of rows) {
        if (!row || typeof row.group !== "string" || typeof row.id !== "string" || !this.route(row.group)?.members.includes(row.id)) continue;
        const { group, id, failures, retryAt, error, lastUsed } = row;
        if (!Number.isSafeInteger(failures) || failures < 0 || !Number.isSafeInteger(retryAt) || retryAt < 0) continue;
        // Keep the absolute deadline even if it has elapsed. The next request owns the first probe.
        this.health.set(`${group}:${id}`, { failures, retryAt, probing: false, error: typeof error === "string" ? error : undefined });
        if (lastUsed === true) this.last.set(group, id);
      }
    } catch {
      // A corrupt health cache must not prevent the Host from starting.
    }
  }

  private persist() {
    if (!this.kv) return;
    const rows = [];
    for (const [slot, { failures, retryAt, error }] of this.health) {
      const [group, id] = slot.split(":");
      const lastUsed = this.last.get(group!) === id;
      if (failures || retryAt || error || lastUsed) rows.push({ group, id, failures, retryAt, error, lastUsed });
    }
    const value = JSON.stringify(rows);
    if (value === this.saved) return;
    try {
      this.kv.setKv(healthKey, value);
      this.saved = value;
    } catch {
      // Storage failures must never cause the same request to be replayed on a backup.
      console.warn("无法保存 Codex 路由状态");
    }
  }

  private snapshot(group: string): Snapshot | undefined {
    const route = this.route(group);
    if (!route) return;
    const { failover, timeoutSeconds, members } = route;
    const lines = (failover ? members : members.slice(0, 1)).map((id) => {
      const slot = `${group}:${id}`;
      // Share health across turns until a reset or endpoint edit detaches the old entry.
      const health = this.health.get(slot) ?? fresh();
      this.health.set(slot, health);
      const member = this.member(id);
      return { id, member: member && { ...member }, health };
    });
    return { failover, timeoutSeconds, lines };
  }

  // A tool call can cause several HTTP requests in one turn. Independent threads share a server.
  trackTurns(group: string, client: CodexRpcClient) {
    const active = new Map<string, ActiveTurn>();
    this.turns.set(group, active);
    client.on("notification", (n) => {
      if (n.method === "turn/started") {
        const { threadId, turn } = n.params;
        if (active.get(threadId)?.id === turn.id) return;
        const route = this.snapshot(group);
        if (route) active.set(threadId, { id: turn.id, route });
      } else if (n.method === "turn/completed") {
        const { threadId, turn } = n.params;
        if (active.get(threadId)?.id === turn.id) active.delete(threadId);
      } else if (n.method === "thread/closed") {
        active.delete(n.params.threadId);
      }
    });
    client.once("close", () => {
      active.clear();
      if (this.turns.get(group) === active) this.turns.delete(group);
    });
  }

  private requestRoute(group: string, req: IncomingMessage) {
    const active = this.turns.get(group);
    if (!active) return this.snapshot(group);
    const metadata = req.headers["x-codex-turn-metadata"];
    let thread = req.headers["thread-id"];
    let turn: string | undefined;
    if (typeof metadata === "string") {
      try {
        const info = JSON.parse(metadata);
        if (typeof info.thread_id === "string") thread ??= info.thread_id;
        if (typeof info.turn_id === "string") turn = info.turn_id;
      } catch { /* Older clients can still identify a turn by thread. */ }
    }
    thread ??= req.headers["session-id"] ?? req.headers.session_id ?? req.headers.conversation_id;
    if (typeof thread === "string") {
      const current = active.get(thread);
      if (current && (!turn || current.id === turn)) return current.route;
      // The HTTP request can race the turn/started notification on the other socket.
      const route = this.snapshot(group);
      if (route && turn) active.set(thread, { id: turn, route });
      return route;
    }
    if (active.size === 1) return active.values().next().value!.route;
    if (active.size > 1) return null;
    return this.snapshot(group);
  }

  async open(id: string) {
    const port = await (this.port ??= listenInStudioRange(this.server).catch((err) => { this.port = undefined; throw err; }));
    const key = this.grants.get(id) ?? randomBytes(32).toString("hex");
    this.grants.set(id, key);
    return { baseUrl: `http://127.0.0.1:${port}/${id}`, key };
  }

  close() {
    this.kv = undefined;
    this.grants.clear();
    this.turns.clear();
    this.server.close();
    this.server.closeAllConnections();
  }

  reset(group: string, id: string) {
    this.health.delete(`${group}:${id}`);
    if (this.last.get(group) === id) this.last.delete(group);
    this.persist();
  }

  forget(group: string) {
    this.grants.delete(group);
    this.turns.delete(group);
    this.last.delete(group);
    for (const slot of this.health.keys()) if (slot.startsWith(`${group}:`)) this.health.delete(slot);
    this.persist();
  }

  status(group: string, route: CodexRoute): RouteStatus[] {
    return route.members.map((id) => {
      const { retryAt, probing, error } = this.health.get(`${group}:${id}`) ?? fresh();
      return { id, lastUsed: this.last.get(group) === id, retryAt, probing, error };
    });
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const match = /^\/(ch-[a-f0-9]{8})(\/responses(?:\/compact)?)(?:\?.*)?$/.exec(req.url ?? "");
    const group = match?.[1] ?? "";
    const key = this.grants.get(group);
    if (!key || req.method !== "POST" || req.headers.authorization !== `Bearer ${key}`) return reject(res, 403, "无效的路由请求");
    const route = this.requestRoute(group, req);
    if (route === null) return reject(res, 409, "无法确定请求所属的 Codex 轮次");
    if (!route) return reject(res, 404, "路由已删除");
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > limit) return reject(res, 413, "路由请求超过 64 MB");
      chunks.push(chunk);
    }
    const body = Buffer.concat(chunks);
    let lastError = "";
    for (const { id, member, health: h } of route.lines) {
      if (res.destroyed) return;
      const slot = `${group}:${id}`;
      if (route.failover && (h.probing || h.retryAt > this.now())) continue;
      if (!member?.key) { lastError = h.error = "未设置 Key"; this.persist(); continue; }
      const probe = route.failover && !!h.retryAt;
      if (probe) h.probing = true;
      const abort = new AbortController();
      const stop = () => abort.abort();
      res.once("close", stop);
      const timer = setTimeout(stop, route.timeoutSeconds * 1000);
      let reason = "连接失败或响应中断";
      let delay = 0;
      let recorded = false;
      const recordFault = () => {
        if (recorded || (route.failover && h.retryAt && !probe)) return;
        recorded = true;
        lastError = h.error = abort.signal.aborted ? "首响超时" : reason;
        if (!route.failover) return;
        h.failures++;
        if (delay > 0 || probe || h.failures >= 2) h.retryAt = this.now() + Math.max(delay, Math.min(300000, 60000 * 2 ** Math.max(0, h.failures - 2)));
      };
      let response: IncomingMessage | undefined;
      let events: ResponseEvents | undefined;
      try {
        response = await upstream(member, match![2]!, body, req, abort.signal);
        const code = response.statusCode!;
        if ([401, 402, 403, 408, 429].includes(code) || code >= 500 || code < 200 || (code >= 300 && code < 400)) {
          reason = `HTTP ${code}`;
          const after = response.headers["retry-after"];
          if (after) delay = Math.min(86400000, /^\d+$/.test(after) ? Number(after) * 1000 : Date.parse(after) - this.now() || 0);
          if ([401, 402, 403, 429].includes(code)) delay = Math.max(delay, 60000);
          throw new Error(reason);
        }
        const type = response.headers["content-type"] ?? "application/json";
        if (code < 400 && type.includes("text/event-stream")) events = new ResponseEvents();
        if (code < 400 && !events && !type.includes("json")) { reason = "响应格式不兼容"; throw new Error(reason); }
        const beginResponse = () => {
          clearTimeout(timer);
          response!.setTimeout(300000, () => response?.destroy());
          if (this.health.get(slot) === h && this.last.get(group) !== id) {
            this.last.set(group, id);
            this.persist();
          }
          res.statusCode = code;
          res.setHeader("content-type", type);
        };
        // A non-retryable 4xx is final and proves the channel answers a probe.
        // Wait for the first write to send headers so an empty error can use JSON.
        if (code >= 400) beginResponse();
        const pending: Buffer[] = [];
        let pendingSize = 0;
        // Do not commit headers on a heartbeat. Once committed, never replay a partial stream.
        for await (const chunk of response) {
          let data: Buffer = chunk;
          events?.push(data);
          if (events?.fault) {
            ({ reason, delay } = events.fault);
            if (!events.started) throw new Error(reason);
            recordFault();
          }
          if (code < 400 && !res.headersSent) {
            if (events && !events.started) {
              if ((pendingSize += data.length) > 2 * 1024 * 1024) throw new Error("invalid SSE");
              pending.push(data);
              continue;
            }
            beginResponse();
            if (pending.length) {
              data = Buffer.concat([...pending, data]);
              pending.length = 0;
            }
          }
          if (!res.write(data)) await once(res, "drain", { signal: abort.signal });
        }
        if ((code < 400 && !res.headersSent) || (events && !events.ended)) throw new Error("incomplete");
        if (!events?.fault && this.health.get(slot) === h && (probe || !h.retryAt)) Object.assign(h, fresh(), { error: undefined });
        if (!res.headersSent) return reject(res, code, `上游拒绝了请求（HTTP ${code}）`);
        res.end();
        return;
      } catch {
        if (res.destroyed) return;
        if (res.statusCode >= 400) return reject(res, res.statusCode, `上游拒绝了请求（HTTP ${res.statusCode}）`);
        recordFault();
        if (res.headersSent) return res.destroy();
        if (events?.started) return reject(res, 502, "上游流式响应格式不兼容");
      } finally {
        if (probe) h.probing = false;
        this.persist();
        clearTimeout(timer);
        res.off("close", stop);
        response?.destroy();
      }
    }
    reject(res, 503, route.failover ? "路由组暂无可用渠道，请在设置 → 模型中查看线路状态" : `首选线路请求失败（${lastError}），自动故障转移已关闭`);
  }
}
