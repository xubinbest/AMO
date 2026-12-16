import { createServer, type ServerResponse } from "node:http";
import { createServer as createTcpServer, type Socket } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { listenInStudioRange } from "../../net.js";
import { CodexRouter } from "./router.js";
import { CodexRpcClient, type ServerNotification } from "./rpc-client.js";

const cleanup: (() => void)[] = [];
afterEach(() => { vi.useRealTimers(); for (const close of cleanup.splice(0)) close(); });

async function setup() {
  let now = 1000;
  const calls: string[] = [];
  const group = "ch-1234abcd";
  const route = { members: ["fast", "normal"], failover: true, timeoutSeconds: 1 };
  let primary = (res: ServerResponse): void => { res.writeHead(502).end(); };
  let backup = (res: ServerResponse): void => { res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}'); };
  const server = createServer((req, res) => {
    calls.push(`${req.url} ${req.headers.authorization}`);
    if (req.url?.startsWith("/fast/")) return primary(res);
    backup(res);
  });
  const port = await listenInStudioRange(server);
  const members = new Map(route.members.map((id) => [id, { baseUrl: `http://127.0.0.1:${port}/${id}`, key: `mock-${id}` }]));
  let onRead: (() => void) | undefined;
  const router = new CodexRouter(() => route, (id) => members.get(id), () => {
    onRead?.();
    onRead = undefined;
    return now;
  });
  cleanup.push(() => { router.close(); server.close(); server.closeAllConnections(); });
  const grant = await router.open(group);
  const send = (key = grant.key, signal?: AbortSignal, headers?: Record<string, string>) => fetch(`${grant.baseUrl}/responses`, { method: "POST", headers: { Authorization: `Bearer ${key}`, ...headers }, body: "{}", signal });
  return {
    send, calls, route, router, members, group,
    status: () => router.status(group, route)[0]!,
    advance: (ms: number) => { now += ms; },
    nextClockRead: () => new Promise<void>((resolve) => { onRead = resolve; }),
    respond: (fn: typeof primary) => { primary = fn; },
    fallback: (fn: typeof backup) => { backup = fn; },
  };
}

it("pins addresses, credentials and failover settings separately for concurrent threads", async () => {
  const t = await setup();
  const client = new CodexRpcClient();
  t.router.trackTurns(t.group, client);
  const notify = (method: string, threadId: string, id: string) => client.emit("notification", { method, params: { threadId, turn: { id } } } as ServerNotification);
  const send = (thread: string) => t.send(undefined, undefined, { "thread-id": thread });
  notify("turn/started", "old", "a");
  const fast = t.members.get("fast")!;
  fast.baseUrl += "-new";
  fast.key = "new-key";
  t.router.reset(t.group, "fast");
  t.route.failover = false;
  notify("turn/started", "new", "b");
  expect((await t.send()).status).toBe(409);
  expect((await send("new")).status).toBe(200);
  expect((await send("old")).status).toBe(200);
  expect(t.calls).toEqual(["/fast-new/responses Bearer new-key", "/fast/responses Bearer mock-fast", "/normal/responses Bearer mock-normal"]);
  expect(t.status().error).toBeUndefined();
  notify("turn/completed", "old", "a");
  notify("turn/started", "old", "c");
  notify("turn/completed", "old", "a");
  t.route.members.reverse();
  expect((await send("old")).status).toBe(200);
  expect(t.calls.at(-1)).toBe("/fast-new/responses Bearer new-key");
  client.emit("close");
  expect((await send("old")).status).toBe(200);
  expect(t.calls.at(-1)).toBe("/normal/responses Bearer mock-normal");
});

it("keeps a snapshot if the first HTTP request beats turn/started and drops it on completion", async () => {
  const t = await setup();
  const client = new CodexRpcClient();
  t.router.trackTurns(t.group, client);
  t.respond((r) => r.end("{}"));
  const send = () => t.send(undefined, undefined, { "x-codex-turn-metadata": JSON.stringify({ thread_id: "thread", turn_id: "one" }) });
  await send();
  t.route.members.reverse();
  const params = { threadId: "thread", turn: { id: "one" } };
  client.emit("notification", { method: "turn/started", params } as ServerNotification);
  await send();
  client.emit("notification", { method: "turn/completed", params } as ServerNotification);
  await t.send(undefined, undefined, { "thread-id": "thread" });
  expect(t.calls).toEqual(["/fast/responses Bearer mock-fast", "/fast/responses Bearer mock-fast", "/normal/responses Bearer mock-normal"]);
});

it("does not let a late reply from a replaced endpoint overwrite current route status", async () => {
  const t = await setup();
  const pending = new Promise<ServerResponse>((resolve) => t.respond(resolve));
  const old = t.send();
  const res = await pending;
  t.router.reset(t.group, "fast");
  t.respond((r) => r.writeHead(429).end());
  await t.send();
  res.end("{}");
  expect(await (await old).text()).toBe("{}");
  expect(t.status()).toMatchObject({ error: "HTTP 429", retryAt: 61000, lastUsed: false });
});

it("switches immediately, skips after four failures and reserves the only half-open probe", async () => {
  const t = await setup();
  expect((await t.send("wrong")).status).toBe(403);
  expect(t.calls).toEqual([]);
  for (let i = 0; i < 5; i++) expect(await (await t.send()).json()).toEqual({ ok: true });
  const a = "/fast/responses Bearer mock-fast", b = "/normal/responses Bearer mock-normal";
  expect(t.calls).toEqual([a, b, a, b, a, b, a, b, b]);
  t.advance(60000);
  let unblock!: (res: ServerResponse) => void;
  const pending = new Promise<ServerResponse>((resolve) => { unblock = resolve; });
  t.respond(unblock);
  const probe = t.send();
  const res = await pending;
  expect(t.status().probing).toBe(true);
  expect(await (await t.send()).json()).toEqual({ ok: true });
  res.writeHead(200).end('{}');
  expect(await (await probe).text()).toBe('{}');
  expect(t.status().retryAt).toBe(0);
  t.respond((r) => r.end('{}'));
  await t.send();
  expect(t.calls.slice(-3)).toEqual([a, b, a]);
});

it("respects Retry-After, does not retry client errors or send to a disabled backup", async () => {
  const t = await setup();
  t.respond((r) => r.writeHead(429, { "retry-after": "90" }).end());
  await t.send();
  expect(t.status().retryAt).toBe(91000);
  t.advance(90000);
  t.respond((r) => r.writeHead(400).end('bad input'));
  const rejected = await t.send();
  expect(rejected.status).toBe(400);
  expect(await rejected.text()).toBe("bad input");
  expect(t.status()).toMatchObject({ retryAt: 0, probing: false, error: undefined });
  t.route.failover = false;
  t.respond((r) => r.writeHead(500).end());
  expect((await t.send()).status).toBe(503);
  expect(t.calls).toHaveLength(4);
});

it("preserves empty client errors without failing over or penalizing the channel", async () => {
  const t = await setup();
  for (const status of [400, 404, 422]) {
    t.respond((r) => r.writeHead(status, { "content-type": "text/plain" }).end());
    const response = await t.send();
    expect(response.status).toBe(status);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(await response.json()).toMatchObject({ error: { message: expect.stringContaining(`HTTP ${status}`) } });
  }
  expect(t.status()).toMatchObject({ retryAt: 0, error: undefined });
  expect(t.calls).toEqual(Array(3).fill("/fast/responses Bearer mock-fast"));
});

it("shows a safe error without pausing the primary when failover is disabled", async () => {
  const t = await setup();
  t.route.failover = false;
  t.respond((r) => r.writeHead(401).end("sensitive upstream details"));
  for (let i = 0; i < 2; i++) {
    const response = await t.send();
    expect(response.status).toBe(503);
    const message = await response.text();
    expect(message).toContain("HTTP 401");
    expect(message).not.toContain("sensitive");
    expect(t.status()).toMatchObject({ retryAt: 0, error: "HTTP 401" });
  }
  expect(t.calls).toEqual(Array(2).fill("/fast/responses Bearer mock-fast"));
  t.respond((r) => r.end("{}"));
  await t.send();
  expect(t.status().error).toBeUndefined();
});

const sseHeaders = { "content-type": "text/event-stream" };
const created = 'data: {"type":"response.created"}\n\n';
const completed = 'data: {"type":"response.completed"}\n\n';

it("allows other sessions onto the only recovered backup while the probe is still streaming", async () => {
  const t = await setup();
  t.respond((r) => r.writeHead(429, { "retry-after": "300" }).end());
  t.fallback((r) => r.writeHead(429).end());
  expect((await t.send()).status).toBe(503);
  t.advance(60000);
  const pending = new Promise<ServerResponse>((resolve) => t.fallback(resolve));
  const probe = t.send();
  const r = await pending;
  t.advance(350);
  r.writeHead(200, sseHeaders).write(created);
  const stream = await probe;
  expect(t.router.status(t.group, t.route)[1]).toMatchObject({ probing: false, retryAt: 0, firstResponseMs: 350 });
  t.fallback((res) => res.end("{}"));
  expect((await t.send()).status).toBe(200);
  r.end(completed);
  expect(await stream.text()).toBe(created + completed);
  expect(t.calls).toHaveLength(4);
});

it("tries the last transiently unavailable line once on a new request, never twice for a single POST", async () => {
  const t = await setup();
  t.respond((r) => r.writeHead(429, { "retry-after": "300" }).end());
  t.fallback((r) => r.writeHead(502).end("secret"));
  for (let i = 0; i < 4; i++) expect((await t.send()).status).toBe(503);
  expect(t.calls).toHaveLength(5);
  const pending = new Promise<ServerResponse>((resolve) => t.fallback(resolve));
  const probe = t.send();
  const res = await pending;
  expect(await (await t.send()).text()).toContain("探测中");
  res.writeHead(502).end();
  expect((await probe).status).toBe(503);
  const skipped = await (await t.send()).text();
  expect(skipped).toContain("未发送");
  expect(skipped).toContain("HTTP 429");
  expect(skipped).toContain("HTTP 502");
  expect(skipped).not.toContain("secret");
  expect(t.calls).toHaveLength(6);
  expect(t.router.status(t.group, t.route)[1]).toMatchObject({ failures: 5, retryAt: 61000 });
  t.advance(60000);
  t.fallback((r) => r.end("{}"));
  expect((await t.send()).status).toBe(200);
});

it("recovers the ordinary line early without waiting out the group cooldown", async () => {
  const t = await setup();
  t.fallback((r) => r.writeHead(503).end());
  for (let i = 0; i < 4; i++) await t.send();
  t.fallback((r) => r.end("{}"));
  expect((await t.send()).status).toBe(200);
  expect(t.calls).toHaveLength(9);
  expect(t.calls.at(-1)).toContain("/normal/");
  expect(t.router.status(t.group, t.route)[1]).toMatchObject({ failures: 0, retryAt: 0, lastSuccessAt: 1000, lastFailureAt: 1000 });
});

it("does not clear a concurrent Retry-After when an earlier probe succeeds", async () => {
  const t = await setup();
  const pending = new Promise<ServerResponse>((resolve) => t.respond(resolve));
  const delayed = t.send();
  const old = await pending;
  t.respond((r) => r.writeHead(429).end());
  await t.send();
  t.advance(60000);
  const retry = new Promise<ServerResponse>((resolve) => t.respond(resolve));
  const probe = t.send();
  const active = await retry;
  old.writeHead(429, { "retry-after": "180" }).end();
  expect((await delayed).status).toBe(200);
  active.end("{}");
  expect((await probe).status).toBe(200);
  expect(t.status()).toMatchObject({ retryAt: 241000, error: "HTTP 429", probing: false });
});

it("never bypasses a stream rate limit or an explicit wait beyond one day", async () => {
  const t = await setup();
  const error = 'data: {"type":"error","code":"rate_limit_exceeded"}\n\n';
  t.respond((r) => r.writeHead(200, { ...sseHeaders, "retry-after": "172800" }).end(error));
  t.fallback((r) => r.writeHead(402).end());
  expect((await t.send()).status).toBe(503);
  expect(t.status()).toMatchObject({ retryAt: 172801000 });
  expect(await (await t.send()).text()).toContain("未发送");
  expect(t.calls).toHaveLength(2);
});

it.each([401, 402, 403, 429, 503])("respects mandatory cooldowns including Retry-After (HTTP %i)", async (status) => {
  const t = await setup();
  t.respond((r) => r.writeHead(status, status === 503 ? { "retry-after": "180" } : {}).end("secret"));
  t.fallback((r) => r.writeHead(429).end("private"));
  const failure = await (await t.send()).text();
  expect(failure).toContain("首选");
  expect(failure).toContain("备用 1");
  expect(failure).toContain("HTTP " + status);
  expect(failure).not.toMatch(/secret|private|mock-|127\.0\.0\.1/);
  expect(await (await t.send()).text()).toContain("未发送");
  expect(t.calls).toHaveLength(2);
});

it("gives an active heartbeat bounded extra time and a fresh, longer deadline to the last line", async () => {
  const t = await setup();
  t.route.timeoutSeconds = 60;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const tick = async (ms: number) => { t.advance(ms); await vi.advanceTimersByTimeAsync(ms); };
  const primary = new Promise<ServerResponse>((resolve) => t.respond(resolve));
  const backup = new Promise<ServerResponse>((resolve) => t.fallback(resolve));
  const request = t.send();
  const a = await primary;
  await tick(50000);
  // Wait for the router to timestamp each heartbeat before advancing its clock.
  const ping = t.nextClockRead();
  a.writeHead(200, sseHeaders).write(": ping\n\n");
  await ping;
  await tick(15000);
  expect(t.status().error).toBeUndefined();
  expect(a.destroyed).toBe(false);
  const again = t.nextClockRead();
  a.write('event: ping\ndata: {}\n\n');
  await again;
  await tick(25000);
  const b = await backup;
  expect(t.status().error).toContain("心跳");
  expect(t.status().error).toContain("90 秒");
  await tick(119000);
  b.writeHead(200, sseHeaders).end(created + completed);
  expect((await request).status).toBe(200);
  expect(t.router.status(t.group, t.route)[1]).toMatchObject({ firstResponseMs: 119000, failures: 0 });
});

it("bounds a stalled TLS handshake separately from waiting for HTTP headers", async () => {
  const t = await setup();
  t.route.timeoutSeconds = 60;
  const server = createTcpServer();
  const port = await listenInStudioRange(server);
  t.members.get("fast")!.baseUrl = `https://127.0.0.1:${port}`;
  cleanup.push(() => server.close());
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const connected = new Promise<Socket>((resolve) => server.once("connection", resolve));
  const result = t.send();
  const socket = await connected;
  cleanup.push(() => socket.destroy());
  await vi.advanceTimersByTimeAsync(10000);
  expect((await result).status).toBe(200);
  expect(t.status().error).toBe("连接超时（10 秒）");
});

it("distinguishes no headers from an empty stream and skips a backup with no key", async () => {
  const t = await setup();
  t.members.delete("normal");
  t.respond(() => {});
  expect(await (await t.send()).text()).toContain("等待响应头超时（2 秒）");
  t.route.failover = false;
  t.respond((r) => { r.writeHead(200, sseHeaders); r.flushHeaders(); });
  expect(await (await t.send()).text()).toContain("等待数据超时（1 秒）");
});

const failed = 'event: response.failed\r\ndata: {"type":"response.failed",\r\ndata: "response":{"error":{"code":"server_error"}}}\r\n\r\n';

it("retries an initial SSE fault but counts a later fault without replay, even in one chunk", async () => {
  const t = await setup();
  t.respond((r) => r.writeHead(200, sseHeaders).end(": ping\n\n" + failed));
  expect(await (await t.send()).json()).toEqual({ ok: true });
  expect(t.status()).toMatchObject({ error: "上游服务异常", retryAt: 0 });
  t.respond((r) => r.writeHead(200, sseHeaders).end(created + failed));
  expect(await (await t.send()).text()).toBe(created + failed);
  expect(t.status()).toMatchObject({ error: "上游服务异常", failures: 2, retryAt: 0 });
  t.respond((r) => r.writeHead(200, sseHeaders).end(failed));
  expect(await (await t.send()).json()).toEqual({ ok: true });
  const a = "/fast/responses Bearer mock-fast", b = "/normal/responses Bearer mock-normal";
  expect(t.calls).toEqual([a, b, a, a, b]);
});

it("counts a split rate limit after delivery and ignores event names in model output", async () => {
  const t = await setup();
  const text = 'data: {"type":"response.output_text.delta","delta":"response.completed response.failed"}\n\n';
  const error = 'event: error\ndata: {"type":"error","code":"rate_limit_exceeded"}\n\n';
  let upstream!: ServerResponse;
  t.respond((r) => {
    upstream = r;
    r.writeHead(200, sseHeaders).write(created + text + error.slice(0, 25));
  });
  const response = await t.send();
  upstream.end(error.slice(25));
  expect(await response.text()).toBe(created + text + error);
  expect(t.status()).toMatchObject({ error: "上游限流或额度不足", retryAt: 61000 });
  expect(t.calls).toHaveLength(1);
  expect(await (await t.send()).json()).toEqual({ ok: true });
  expect(t.calls).toHaveLength(2);
});

it("forwards a non-retryable SSE failure as-is without penalizing the channel", async () => {
  const t = await setup();
  t.respond((r) => r.writeHead(429).end());
  await t.send();
  t.advance(60000);
  const invalid = 'data: {"type":"error","code":"invalid_prompt"}\n\n';
  t.respond((r) => r.writeHead(200, sseHeaders).end(invalid));
  expect(await (await t.send()).text()).toBe(invalid);
  expect(t.calls).toHaveLength(3);
  expect(t.status()).toMatchObject({ retryAt: 0, probing: false, error: undefined });
  expect(t.status().lastSuccessAt).toBeUndefined();
});

it("times out heartbeats, but never replays a stream after delivery", async () => {
  const t = await setup();
  t.respond((r) => r.writeHead(200, { "content-type": "text/event-stream" }).write(": ping\n\n"));
  expect(await (await t.send()).json()).toEqual({ ok: true });
  expect(t.status().error).toContain("心跳");
  t.respond((r) => {
    r.writeHead(200, { "content-type": "text/event-stream" }).write('data: {"type":"response.created"}\n\n');
    setTimeout(() => r.end(), 30);
  });
  const result = await t.send();
  await expect(result.text()).rejects.toThrow();
  expect(t.calls).toHaveLength(3);
  expect(t.status()).toMatchObject({ retryAt: 0, failures: 2 });
});

it("stops the upstream on cancellation without counting it as a fault", async () => {
  const t = await setup();
  const cancel = new AbortController();
  const closed = new Promise<void>((resolve) => t.respond((r) => { r.on("close", resolve); cancel.abort(); }));
  await expect(t.send(undefined, cancel.signal)).rejects.toThrow();
  await closed;
  expect(t.calls).toHaveLength(1);
  expect(t.status().error).toBeUndefined();
});
