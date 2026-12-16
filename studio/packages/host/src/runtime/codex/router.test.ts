import { createServer, type ServerResponse } from "node:http";
import { afterEach, expect, it } from "vitest";
import { listenInStudioRange } from "../../net.js";
import { CodexRouter } from "./router.js";
import { CodexRpcClient, type ServerNotification } from "./rpc-client.js";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0)) close(); });

async function setup() {
  let now = 1000;
  const calls: string[] = [];
  const group = "ch-1234abcd";
  const route = { members: ["fast", "normal"], failover: true, timeoutSeconds: 1 };
  let primary = (res: ServerResponse): void => { res.writeHead(502).end(); };
  const server = createServer((req, res) => {
    calls.push(`${req.url} ${req.headers.authorization}`);
    if (req.url?.startsWith("/fast/")) return primary(res);
    res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
  });
  const port = await listenInStudioRange(server);
  const members = new Map(route.members.map((id) => [id, { baseUrl: `http://127.0.0.1:${port}/${id}`, key: `mock-${id}` }]));
  const router = new CodexRouter(() => route, (id) => members.get(id), () => now);
  cleanup.push(() => { router.close(); server.close(); server.closeAllConnections(); });
  const grant = await router.open(group);
  const send = (key = grant.key, signal?: AbortSignal, headers?: Record<string, string>) => fetch(`${grant.baseUrl}/responses`, { method: "POST", headers: { Authorization: `Bearer ${key}`, ...headers }, body: "{}", signal });
  return { send, calls, route, router, members, group, status: () => router.status(group, route)[0]!, advance: (ms: number) => { now += ms; }, respond: (fn: typeof primary) => { primary = fn; } };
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

it("switches immediately, skips after two failures and reserves the only half-open probe", async () => {
  const t = await setup();
  expect((await t.send("wrong")).status).toBe(403);
  expect(t.calls).toEqual([]);
  for (let i = 0; i < 3; i++) expect(await (await t.send()).json()).toEqual({ ok: true });
  const a = "/fast/responses Bearer mock-fast", b = "/normal/responses Bearer mock-normal";
  expect(t.calls).toEqual([a, b, a, b, b]);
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
const failed = 'event: response.failed\r\ndata: {"type":"response.failed",\r\ndata: "response":{"error":{"code":"server_error"}}}\r\n\r\n';

it("retries an initial SSE fault but counts a later fault without replay, even in one chunk", async () => {
  const t = await setup();
  t.respond((r) => r.writeHead(200, sseHeaders).end(": ping\n\n" + failed));
  expect(await (await t.send()).json()).toEqual({ ok: true });
  expect(t.status()).toMatchObject({ error: "上游服务异常", retryAt: 0 });
  t.respond((r) => r.writeHead(200, sseHeaders).end(created + failed));
  expect(await (await t.send()).text()).toBe(created + failed);
  expect(t.status()).toMatchObject({ error: "上游服务异常", retryAt: 61000 });
  expect(await (await t.send()).json()).toEqual({ ok: true });
  const a = "/fast/responses Bearer mock-fast", b = "/normal/responses Bearer mock-normal";
  expect(t.calls).toEqual([a, b, a, b]);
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
});

it("times out heartbeats, but never replays a stream after delivery", async () => {
  const t = await setup();
  t.respond((r) => r.writeHead(200, { "content-type": "text/event-stream" }).write(": ping\n\n"));
  expect(await (await t.send()).json()).toEqual({ ok: true });
  expect(t.status().error).toBe("首响超时");
  t.respond((r) => {
    r.writeHead(200, { "content-type": "text/event-stream" }).write('data: {"type":"response.created"}\n\n');
    setTimeout(() => r.end(), 30);
  });
  const result = await t.send();
  await expect(result.text()).rejects.toThrow();
  expect(t.calls).toHaveLength(3);
  expect(t.status().retryAt).toBeGreaterThan(0);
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
