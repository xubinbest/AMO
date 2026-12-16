import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { removeTempDir } from "@amo-studio/testkit";
import { listenInStudioRange } from "../../net.js";
import { Store } from "../../store/store.js";
import { ChannelRegistry } from "../channels.js";
import { StaticCredentialReader } from "../credentials.js";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });

async function setup() {
  const calls: string[] = [];
  let status = 429;
  const server = createServer((req, res) => {
    req.resume();
    calls.push(req.url!);
    if (req.url === "/first/responses" && status !== 200) {
      if (status === 429) res.setHeader("Retry-After", "600");
      res.writeHead(status).end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
  });
  const base = `http://127.0.0.1:${await listenInStudioRange(server)}`;
  cleanup.push(() => { server.close(); server.closeAllConnections(); });

  // Reopen the actual database. Only the simulated system credential store survives in memory.
  const root = mkdtempSync(join(tmpdir(), "amo-studio-test-route-"));
  const credentials = new StaticCredentialReader({});
  const open = () => {
    const kv = new Store(join(root, "studio.db"));
    const registry = new ChannelRegistry({ kv, credentials, builtins: [], codexProviders: {}, claudeProviders: {} });
    return { registry, kv, close() { registry.router.close(); kv.close(); } };
  };
  let host = open();
  cleanup.push(() => { host.close(); removeTempDir(root); });
  const add = (label: string) => host.registry.create({ kind: "codex", label, baseUrl: `${base}/${label}`, models: ["mock-model"], key: "mock-key" }).id;
  const first = add("first"), backup = add("backup"), extra = add("extra");
  const route = { members: [first, backup], failover: true, timeoutSeconds: 10 };
  const group = host.registry.create({ kind: "codex", label: "路由", route }).id;
  return {
    first, backup, extra, group, route, calls, base,
    get registry() { return host.registry; },
    get kv() { return host.kv; },
    restart() { host.close(); host = open(); },
    rows: () => host.registry.routeStatus(group),
    async send(code: number) {
      status = code;
      const grant = await host.registry.router.open(group);
      const response = await fetch(`${grant.baseUrl}/responses`, { method: "POST", headers: { authorization: `Bearer ${grant.key}` }, body: '{"model":"mock-model"}' });
      expect(await response.json()).toEqual({ ok: true });
    },
  };
}

it("keeps the absolute Retry-After deadline, error and last used route across Host restarts and renames", async () => {
  const t = await setup();
  const before = Date.now();
  await t.send(429);
  const rows = t.rows();
  expect(rows[0]).toMatchObject({ id: t.first, error: "HTTP 429", probing: false, lastUsed: false });
  expect(rows[0]!.retryAt).toBeGreaterThanOrEqual(before + 600_000);
  expect(rows[0]!.retryAt).toBeLessThanOrEqual(Date.now() + 600_000);
  expect(rows[1]).toMatchObject({ id: t.backup, lastUsed: true });
  t.restart();
  expect(t.rows()).toEqual(rows);
  t.registry.update(t.first, { label: "改名后的首选" });
  t.registry.update(t.group, { label: "改名后的路由" });
  t.restart();
  expect(t.rows()).toEqual(rows);
  await t.send(200);
  expect(t.calls).toEqual(["/first/responses", "/backup/responses", "/backup/responses"]);
});

it("persists only route health and allows a fresh probe after the cooldown elapsed offline", async () => {
  const t = await setup();
  await t.send(429);
  const rows = JSON.parse(t.kv.getKv("codexRouteHealth")!.value);
  expect(rows).toEqual([
    { group: t.group, id: t.first, failures: 1, retryAt: t.rows()[0]!.retryAt, error: "HTTP 429", lastUsed: false, lastFailureAt: expect.any(Number), lastFailure: "HTTP 429" },
    { group: t.group, id: t.backup, failures: 0, retryAt: 0, lastUsed: true, lastSuccessAt: expect.any(Number), firstResponseMs: expect.any(Number) },
  ]);
  rows[0].retryAt = Date.now() - 1000;
  t.kv.setKv("codexRouteHealth", JSON.stringify(rows));
  t.restart();
  expect(t.rows()[0]).toMatchObject({ retryAt: rows[0].retryAt, probing: false });
  await t.send(200);
  expect(t.calls.at(-1)).toBe("/first/responses");
  t.restart();
  expect(t.rows()[0]).toMatchObject({ retryAt: 0, lastUsed: true, error: undefined, failures: 0, lastFailure: "HTTP 429", lastSuccessAt: expect.any(Number) });
  expect(t.rows()[1]?.lastUsed).toBe(false);
  t.registry.remove(t.group);
  expect(JSON.parse(t.kv.getKv("codexRouteHealth")!.value)).toEqual([]);
});

it("counts failures on both sides of a restart toward the same cooldown", async () => {
  const t = await setup();
  await t.send(502);
  await t.send(502);
  await t.send(502);
  t.restart();
  expect(t.rows()[0]).toMatchObject({ error: "HTTP 502", retryAt: 0, failures: 3 });
  await t.send(502);
  expect(t.rows()[0]!.retryAt).toBeGreaterThan(Date.now());
  await t.send(200);
  expect(t.calls).toEqual([...Array(4).fill(["/first/responses", "/backup/responses"]).flat(), "/backup/responses"]);
});

it.each(["manual reset", "remove and re-add", "URL change", "key change"])("does not restore old cooldown after %s", async (action) => {
  const t = await setup();
  await t.send(429);
  t.restart();
  expect(t.rows()[0]!.retryAt).toBeGreaterThan(Date.now());
  if (action === "manual reset") t.registry.update(t.group, { resetMember: t.first });
  if (action === "remove and re-add") {
    t.registry.update(t.group, { route: { ...t.route, members: [t.backup, t.extra] } });
    t.registry.update(t.group, { route: t.route });
  }
  if (action === "URL change") t.registry.update(t.first, { baseUrl: `${t.base}/new` });
  if (action === "key change") t.registry.update(t.first, { key: "replacement-mock-key" });
  t.restart();
  expect(t.rows()[0]).toMatchObject({ id: t.first, retryAt: 0, probing: false });
  expect(t.rows()[0]!.error).toBeUndefined();
  expect(t.rows()[1]?.lastUsed).toBe(true);
  await t.send(200);
  expect(t.calls.slice(2)).toEqual([action === "URL change" ? "/new/responses" : "/first/responses"]);
});
