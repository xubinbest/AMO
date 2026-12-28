import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { removeTempDir, standInPort } from "@amo-studio/testkit";
import * as host from "./host-link.js";
import { offerSourceHostRestart } from "./source-host.js";

let root = "";
afterEach(() => {
  vi.restoreAllMocks();
  if (root) removeTempDir(root);
});

function setup() {
  root = mkdtempSync(join(tmpdir(), "amo-source-host-"));
  const conn: host.HostConnection = { url: `http://127.0.0.1:${standInPort()}`, token: "test", child: null, pid: 31740 };
  const link = { dataDir: root, hostBin: join(root, "dist", "bin.js"), version: "dev" };
  const startedAt = "2026-12-28T12:47:07.425Z";
  const old = new Date("2026-12-28T12:00:00Z");
  const built = new Date("2026-12-28T13:19:01Z");
  const route = join(root, "dist", "features", "remote", "routes.js");
  mkdirSync(join(root, "dist", "features", "remote"), { recursive: true });
  writeFileSync(join(root, "host.json"), JSON.stringify({ pid: conn.pid, url: conn.url, startedAt }));
  writeFileSync(link.hostBin, "");
  utimesSync(link.hostBin, old, old);
  writeFileSync(route, "");
  utimesSync(route, built, built);
  writeFileSync(route + ".map", "");
  utimesSync(route + ".map", built, built);
  const state = { ok: true, pid: conn.pid, version: "dev", running: 0 };
  const health = vi.spyOn(host, "readHostJson").mockResolvedValue(state);
  const shutdown = vi.spyOn(host, "requestShutdown").mockResolvedValue({ ok: true, running: 0 });
  const wait = vi.spyOn(host, "waitForExit").mockResolvedValue(true);
  const ask = vi.fn(async (_running: number) => true);
  const check = () => offerSourceHostRestart(link, conn, ask);
  return { link, conn, route, old, state, health, shutdown, wait, ask, check };
}

describe("a source window reconnecting to a resident Host", () => {
  it("detects an incremental route build, asks first and waits for that Host to exit without interrupting sessions", async () => {
    const { check, ask, conn, shutdown, wait } = setup();
    expect(await check()).toBe(true);
    expect(ask).toHaveBeenCalledWith(0);
    expect(shutdown).toHaveBeenCalledWith(conn, false);
    expect(wait).toHaveBeenCalledWith(conn.pid, 30_000);
  });

  it("ignores packaged builds, a new child, other processes and newer source maps alone", async () => {
    const { link, conn, state, check, ask, shutdown, health, route, old } = setup();
    expect(await offerSourceHostRestart({ ...link, version: "1.0" }, conn, ask)).toBe(false);
    expect(await offerSourceHostRestart(link, { ...conn, child: {} as NonNullable<host.HostConnection["child"]> }, ask)).toBe(false);
    expect(await offerSourceHostRestart(link, { ...conn, pid: 123 }, ask)).toBe(false);
    expect(health).not.toHaveBeenCalled();
    for (const other of [null, { ...state, pid: 123 }, { ...state, version: "1.0" }, { ...state, running: undefined }]) {
      health.mockResolvedValueOnce(other);
      expect(await check()).toBe(false);
    }
    utimesSync(route, old, old);
    expect(await check()).toBe(false);
    expect(ask).not.toHaveBeenCalled();
    expect(shutdown).not.toHaveBeenCalled();
  });

  it("keeps the Host if declined or busy, including sessions started while deciding", async () => {
    const { check, ask, state, health, shutdown } = setup();
    ask.mockResolvedValueOnce(false);
    expect(await check()).toBe(false);
    health.mockResolvedValueOnce({ ...state, running: 1 });
    expect(await check()).toBe(false);
    health.mockResolvedValueOnce(state).mockResolvedValueOnce({ ...state, running: 2 });
    expect(await check()).toBe(false);
    expect(ask.mock.calls).toEqual([[0], [1], [0], [2]]);
    expect(shutdown).not.toHaveBeenCalled();
  });

  it("honours a last-moment refusal and never retries with interrupt", async () => {
    const { check, conn, shutdown, wait, ask } = setup();
    shutdown.mockResolvedValueOnce({ ok: false, reason: "running", running: 1 });
    expect(await check()).toBe(false);
    expect(ask).toHaveBeenLastCalledWith(1);
    expect(shutdown.mock.calls).toEqual([[conn, false]]);
    expect(wait).not.toHaveBeenCalled();
  });

  it("does not proceed if the Host changed, failed to accept shutdown, or is still exiting", async () => {
    const { check, state, health, shutdown, wait } = setup();
    health.mockResolvedValueOnce(state).mockResolvedValueOnce({ ...state, pid: 123 });
    await expect(check()).rejects.toThrow(host.HostStartError);
    expect(shutdown).not.toHaveBeenCalled();
    shutdown.mockResolvedValueOnce({ ok: false, reason: "unsupported" });
    await expect(check()).rejects.toThrow(host.HostStartError);
    expect(wait).not.toHaveBeenCalled();
    wait.mockResolvedValueOnce(false);
    await expect(check()).rejects.toThrow(host.HostStartError);
  });
});
