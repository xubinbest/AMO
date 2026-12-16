import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import { request as secureRequest } from "node:https";
import { codexRouteTiming, type CodexRoute, type RouteStatus } from "@amo-studio/protocol";
import { listenInStudioRange } from "../../net.js";
import type { ChannelRegistryOptions } from "../channels.js";
import type { CodexRpcClient } from "./rpc-client.js";

type Member = { baseUrl: string; key: string | null };
type Health = Omit<RouteStatus, "id" | "lastUsed" | "probing"> & { canProbeEarly?: boolean; probe?: symbol };
type Line = { id: string; member?: Member; health: Health };
type Snapshot = Pick<CodexRoute, "failover" | "timeoutSeconds"> & { lines: Line[] };
type ActiveTurn = { id: string; route: Snapshot };
type RouteRequest = { req: IncomingMessage; res: ServerResponse; group: string; path: string; body: Buffer; route: Snapshot };
const healthKey = "codexRouteHealth";
const fresh = (): Health => ({ failures: 0, retryAt: 0 });
const limit = 64 * 1024 * 1024;
const cooldownMs = 60000;
const failureThreshold = 4;
const connectMs = 10000;
class ConnectTimeout extends Error {}

function ready(line: Line, now: number) {
  return !!line.member?.key && !line.health.probe && line.health.retryAt <= now;
}

// Only a new request may try a paused line. Spend one shared chance for the whole
// group, never one per waiting session or per provider. Hard limits never opt in.
function earlyProbe(lines: Line[], now: number) {
  if (lines.some((line) => line.health.probe || ready(line, now))) return;
  const candidate = lines.findLast((line) => line.member?.key && line.health.canProbeEarly);
  if (candidate) for (const { health } of lines) health.canProbeEarly = false;
  return candidate;
}

function retryDelay(after: string | undefined, now: number) {
  if (!after) return 0;
  const ms = /^\d+$/.test(after) ? Number(after) * 1000 : Date.parse(after) - now;
  return Number.isSafeInteger(now + ms) && ms > 0 ? ms : 0;
}

// Heartbeats can refresh the idle window but cannot move the absolute deadline.
function firstResponseTimer(start: number, seconds: number, last: boolean, timeout: (elapsed: number) => void) {
  const { wait, limit } = codexRouteTiming(seconds, last);
  let deadline = start + wait * 1000;
  const expire = () => timeout(Math.ceil((deadline - start) / 1000));
  let timer = setTimeout(expire, wait * 1000);
  return {
    heartbeat(now: number) {
      const next = Math.min(start + limit * 1000, now + wait * 1000);
      if (next <= deadline) return;
      clearTimeout(timer);
      deadline = next;
      timer = setTimeout(expire, deadline - now);
    },
    clear() { clearTimeout(timer); },
  };
}

// Inspect complete SSE events, never the model's text or the boundaries of HTTP chunks.
// Keep forwarding the original bytes, including comments and split UTF-8 characters.
class ResponseEvents {
  private decoder = new TextDecoder();
  private rest = "";
  started = false;
  ended = false;
  rejected = false;
  heartbeats = 0;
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
      if (name === "ping" || (!data && lines.some((line) => line.startsWith(":")))) {
        this.heartbeats++;
        continue;
      }
      if (!data) continue;
      const event = data === "[DONE]" ? { type: "response.completed" } : JSON.parse(data);
      const type = event.type ?? name;
      if (type === "ping") { this.heartbeats++; continue; }
      if (type === "error" || type === "response.failed" || name === "error" || name === "response.failed") {
        this.rejected = true;
        const error = event.error ?? event.response?.error ?? event;
        const codes = [error.code, error.type];
        if (codes.includes("rate_limit_exceeded") || codes.includes("insufficient_quota")) this.fault = { reason: "上游限流或额度不足", delay: cooldownMs };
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
  if (res.headersSent) return void res.destroy();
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
    const connect = setTimeout(() => out.destroy(new ConnectTimeout()), connectMs);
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
        const health: Health = { failures, retryAt, error: typeof error === "string" ? error : undefined };
        for (const key of ["lastSuccessAt", "lastFailureAt", "firstResponseMs"] as const) {
          if (Number.isSafeInteger(row[key]) && row[key] >= 0) health[key] = row[key];
        }
        if (typeof row.lastFailure === "string") health.lastFailure = row.lastFailure;
        if (retryAt && row.canProbeEarly === true) health.canProbeEarly = true;
        this.health.set(`${group}:${id}`, health);
        if (lastUsed === true) this.last.set(group, id);
      }
    } catch {
      // A corrupt health cache must not prevent the Host from starting.
    }
  }

  private persist() {
    if (!this.kv) return;
    const rows = [];
    for (const [slot, h] of this.health) {
      const [group, id] = slot.split(":");
      const lastUsed = this.last.get(group!) === id;
      const { failures, retryAt, error, lastSuccessAt, lastFailureAt, lastFailure, firstResponseMs } = h;
      if (failures || retryAt || error || lastUsed || lastSuccessAt !== undefined || lastFailureAt !== undefined || firstResponseMs !== undefined)
        rows.push({ group, id, failures, retryAt, error, lastUsed, lastSuccessAt, lastFailureAt, lastFailure, firstResponseMs, canProbeEarly: h.canProbeEarly || undefined });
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
      const { canProbeEarly, probe, ...status } = this.health.get(`${group}:${id}`) ?? fresh();
      return { id, lastUsed: this.last.get(group) === id, probing: !!probe, ...status };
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
    if (res.destroyed) return;
    const context = { req, res, group, path: match![2]!, body: Buffer.concat(chunks), route };
    const rescue = route.failover ? earlyProbe(route.lines, this.now()) : undefined;
    if (rescue) this.persist();
    const issues: { detail: string; retryAt: number }[] = [];
    let sent = false;
    for (const [i, line] of route.lines.entries()) {
      if (res.destroyed) return;
      const { member, health: h } = line;
      const label = i ? `备用 ${i}` : "首选";
      let reason: string;
      if (!member?.key) {
        reason = h.error = "未设置 Key";
        this.persist();
      } else if (route.failover && (rescue ? line !== rescue : !ready(line, this.now()))) {
        reason = h.probe ? "探测中" : `已跳过（${h.error ?? "等待恢复"}）`;
      } else {
        sent = true;
        const now = this.now();
        const last = route.failover && (rescue !== undefined || !route.lines.some((other, j) => j > i && ready(other, now)));
        const failure = await this.forward(context, line, member, last);
        if (!failure) return;
        reason = failure;
      }
      if (!route.failover) return reject(res, 503, `首选线路请求失败（${reason}），自动故障转移已关闭`);
      issues.push({ detail: `${label} ${reason}`, retryAt: h.retryAt });
    }
    const summary = sent ? "路由组请求失败" : "路由组暂无可用渠道，本次未发送";
    // An earlier line's pause may already have elapsed while waiting on a backup.
    const details = issues.map(({ detail, retryAt }) => {
      const seconds = Math.ceil((retryAt - this.now()) / 1000);
      return seconds > 0 ? `${detail}，暂停剩余 ${seconds} 秒` : detail;
    });
    reject(res, 503, [summary, ...details].join("。"));
  }

  /** Return a safe reason only when nothing was delivered and the next line may be used. */
  private async forward({ req, res, group, path, body, route }: RouteRequest, line: Line, member: Member, last: boolean) {
    const { id, health: h } = line;
    const slot = `${group}:${id}`;
    // An older stream may finish after another request has acquired the probe.
    const probe = route.failover && h.retryAt ? Symbol() : undefined;
    if (probe) h.probe = probe;
    const probing = () => probe !== undefined && h.probe === probe;
    const ownsHealth = () => !h.retryAt || probing();
    const abort = new AbortController();
    const stop = () => abort.abort();
    res.once("close", stop);
    const started = this.now();
    let response: IncomingMessage | undefined;
    let events: ResponseEvents | undefined;
    let receivedData = false;
    let reason = "连接失败或响应中断";
    let delay = 0;
    let transient = true;
    let recorded = false;
    const timer = firstResponseTimer(started, route.timeoutSeconds, last, (elapsed) => {
      const stage = !response ? "等待响应头超时" : !receivedData ? "等待数据超时" : events?.heartbeats ? "收到心跳后等待有效响应超时" : "等待完整响应事件超时";
      reason = `${stage}（${elapsed} 秒）`;
      stop();
    });
    const recordFault = () => {
      if (recorded) return;
      recorded = true;
      const now = this.now();
      delay = Math.max(delay, retryDelay(response?.headers["retry-after"], now));
      // An older concurrent failure cannot reopen a circuit or shorten Retry-After.
      if (route.failover && !ownsHealth()) {
        if (delay > 0) {
          h.retryAt = Math.max(h.retryAt, now + delay);
          h.probe = undefined;
          h.canProbeEarly = false;
          h.error = h.lastFailure = reason;
          h.lastFailureAt = now;
        }
        return;
      }
      h.error = h.lastFailure = reason;
      h.lastFailureAt = now;
      h.failures++;
      if (route.failover && (delay > 0 || probing() || h.failures >= failureThreshold)) {
        h.retryAt = now + Math.max(delay, cooldownMs);
        h.canProbeEarly = transient && !probing() && delay <= 0;
      }
    };
    const recover = () => {
      Object.assign(h, fresh(), { error: undefined, canProbeEarly: false, probe: undefined });
    };
    try {
      response = await upstream(member, path, body, req, abort.signal);
      const code = response.statusCode!;
      if ([401, 402, 403, 408, 429].includes(code) || code >= 500 || code < 200 || (code >= 300 && code < 400)) {
        reason = `HTTP ${code}`;
        transient = code === 408 || code >= 500;
        if ([401, 402, 403, 429].includes(code)) delay = cooldownMs;
        throw new Error(reason);
      }
      const type = response.headers["content-type"] ?? "application/json";
      if (code < 400 && type.includes("text/event-stream")) events = new ResponseEvents();
      if (code < 400 && !events && !type.includes("json")) { reason = "响应格式不兼容"; transient = false; throw new Error(reason); }
      const beginResponse = () => {
        timer.clear();
        response!.setTimeout(300000, () => response?.destroy());
        if (code < 400 && !events?.rejected && ownsHealth()) {
          h.firstResponseMs = Math.max(0, this.now() - started);
          // Don't lock other sessions out for the duration of a long tool or reasoning stream.
          if (probing()) recover();
        }
        if (this.health.get(slot) === h && this.last.get(group) !== id) {
          this.last.set(group, id);
          this.persist();
        }
        res.statusCode = code;
        res.setHeader("content-type", type);
      };
      // A non-retryable 4xx is final and proves the channel answers a probe.
      if (code >= 400) beginResponse();
      const pending: Buffer[] = [];
      let pendingSize = 0;
      // Do not commit headers on a heartbeat. Once committed, never replay a partial stream.
      for await (const chunk of response) {
        receivedData = true;
        let data: Buffer = chunk;
        const previous = events?.heartbeats;
        events?.push(data);
        if (events?.fault) {
          ({ reason, delay } = events.fault);
          if (!events.started) throw new Error(reason);
          recordFault();
        }
        if (code < 400 && !res.headersSent) {
          if (events && !events.started) {
            if (events.heartbeats !== previous) timer.heartbeat(this.now());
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
      if (!events?.fault && this.health.get(slot) === h && ownsHealth()) {
        recover();
        if (code < 400 && !events?.rejected) h.lastSuccessAt = this.now();
      }
      if (!res.headersSent) return reject(res, code, `上游拒绝了请求（HTTP ${code}）`);
      res.end();
    } catch (e) {
      if (res.destroyed) return;
      if (res.statusCode >= 400) return reject(res, res.statusCode, `上游拒绝了请求（HTTP ${res.statusCode}）`);
      if (e instanceof ConnectTimeout) reason = `连接超时（${connectMs / 1000} 秒）`;
      recordFault();
      if (res.headersSent) { res.destroy(); return; }
      if (events?.started) return reject(res, 502, "上游流式响应格式不兼容");
      return reason;
    } finally {
      if (probing()) h.probe = undefined;
      this.persist();
      timer.clear();
      res.off("close", stop);
      response?.destroy();
    }
  }
}
