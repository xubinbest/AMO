import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ModelProfile } from "@amo-studio/protocol";
import { mockCodexProvider, removeTempDir, startMockModel, type MockModelServer } from "@amo-studio/testkit";
import { StaticCredentialReader } from "../credentials.js";
import { CodexServerManager, type CodexServerHandle } from "./server-manager.js";
import { resolveCodexCommand } from "./command.js";

// Integration: real `codex app-server` (npm package) against the local mock model. No model budget is spent.
//
// Without its plugins (2026-11-03): an app-server starts `git fetch https://github.com/openai/plugins.git` in the
// background (Codex 0.165, the plugin marketplace sync), and that git inherits the listening socket. When it is started
// just as the test kills the server, `taskkill /T` misses it and it keeps the port for as long as GitHub takes, so the
// restart moved to another port and the next tests failed — not a slow port release, as was thought. Tests reach no
// GitHub either.
const CODEX = (() => {
  const cmd = resolveCodexCommand();
  return { ...cmd, prefixArgs: [...cmd.prefixArgs, "-c", "features.plugins=false"] };
})();

const PROFILE: ModelProfile = { id: "codex-mock", label: "Mock", runtime: "codex", provider: "amo-mock", model: "mock-model", credentialId: "mock" };
const root = mkdtempSync(join(tmpdir(), "amo-studio-test-servers-"));
mkdirSync(join(root, "codex-home"), { recursive: true });
let mock: MockModelServer;
const managers: CodexServerManager[] = [];

function manager(dataDir = join(root, "data"), codexCommand = CODEX) {
  const m = new CodexServerManager({
    dataDir,
    profiles: [PROFILE],
    credentials: new StaticCredentialReader({ mock: "mock-key" }),
    cwd: root,
    env: { CODEX_HOME: join(root, "codex-home") },
    providers: { "amo-mock": mockCodexProvider(mock.baseUrl) },
    portRange: [47940, 47949],
    codexCommand,
    backoffMs: { first: 200, max: 1000 },
  });
  managers.push(m);
  const n = managers.length;
  m.on("log", (l: string) => console.log(`[m${n} ${Date.now() % 100000}] ${l}`));
  m.on("down", (d: unknown) => console.log(`[m${n} ${Date.now() % 100000}] down ${JSON.stringify(d).slice(0, 400)}`));
  m.on("ready", (h: { port: number }) => console.log(`[m${n} ${Date.now() % 100000}] ready ${h.port}`));
  return m;
}

async function runTurn(handle: CodexServerHandle, threadId: string, text: string) {
  const done = new Promise<{ status: string }>((resolve) => {
    handle.client.on("notification", (n) => {
      if (n.method === "turn/completed" && n.params.threadId === threadId) resolve(n.params.turn);
    });
  });
  await handle.client.request("turn/start", { threadId, input: [{ type: "text", text, text_elements: [] }] } as never);
  return done;
}

const nextEvent = <T>(m: CodexServerManager, name: "ready" | "down") => new Promise<T>((resolve) => m.once(name, resolve as never));

beforeAll(async () => {
  mock = await startMockModel();
});

// Each stop waits up to 5 s for the process and 5 s for the port: more than vitest's 10 s for a hook.
afterAll(async () => {
  for (const m of managers) await m.stopAll();
  await mock.close();
  removeTempDir(root);
}, 60_000);

describe("CodexServerManager", () => {
  let first: CodexServerManager;
  let handle: CodexServerHandle;
  let threadId: string;

  it("keeps separate homes and reads only the chosen plan's key even when the terminal has its own route", async () => {
    const official = { ...PROFILE, id: "codex-default", provider: null, credentialId: undefined };
    const a = { ...PROFILE, id: "ch-12345678" };
    const b = { ...PROFILE, id: "ch-abcd9876", provider: "amo-other", credentialId: "other" };
    const credentials = new StaticCredentialReader({ mock: "mock-key", other: "other-key" });
    const read = vi.spyOn(credentials, "read");
    const dataDir = join(root, "isolated");
    const m = new CodexServerManager({
      dataDir, isolated: true, profiles: [official, a, b], credentials, cwd: root,
      env: { OPENAI_BASE_URL: "https://inherited.example", OPENAI_API_KEY: "inherited", CODEX_API_KEY: "inherited", CODEX_HOME: root, AMO_CH_12345678_KEY: "inherited", ANTHROPIC_AUTH_TOKEN: "inherited" },
      providers: { "amo-mock": mockCodexProvider(mock.baseUrl), "amo-other": { ...mockCodexProvider(mock.baseUrl), envKey: "AMO_OTHER_KEY" } },
      portRange: [47940, 47949], codexCommand: CODEX,
    });
    managers.push(m);
    expect(m.execSetup().env.CODEX_HOME).toBe(join(dataDir, "homes", official.id));
    expect(m.execSetup(a.id).env.CODEX_HOME).not.toBe(m.execSetup(b.id).env.CODEX_HOME);
    for (const id of [official.id, a.id, b.id]) expect(Object.values(m.execSetup(id).env)).not.toContain("inherited");
    expect(() => m.execSetup("../outside")).toThrow(/无效/);
    const server = await m.ensure(a.id);
    const started = await server.client.request("thread/start", { cwd: root, approvalPolicy: "never", sandbox: "read-only" } as never);
    expect(started.modelProvider).toBe(a.provider);
    expect((await runTurn(server, started.thread.id, "isolated local turn")).status).toBe("completed");
    expect(read.mock.calls).toEqual([["mock"]]);
    await m.stopAll();
  }, 60_000);

  it("uses the official app-server login and only accepts the ChatGPT login origin", async () => {
    const m = new CodexServerManager({ isolated: true, dataDir: join(root, "official-test"), profiles: [], credentials: new StaticCredentialReader({}), cwd: root });
    const request = vi.fn().mockResolvedValueOnce({ account: { type: "apiKey" } }).mockResolvedValueOnce({ account: { type: "chatgpt" } })
      .mockResolvedValueOnce({ type: "chatgpt", authUrl: "https://auth.openai.com/authorize" })
      .mockResolvedValueOnce({ type: "chatgpt", authUrl: "https://auth.openai.com.example/authorize" });
    const ensure = vi.spyOn(m, "ensure").mockResolvedValue({ client: { request } } as unknown as CodexServerHandle);
    expect(await m.chatGpt("check")).toEqual({ signedIn: false });
    expect(await m.chatGpt("check")).toEqual({ signedIn: true });
    expect(await m.chatGpt("login")).toEqual({ signedIn: false, authUrl: "https://auth.openai.com/authorize" });
    await expect(m.chatGpt("login")).rejects.toThrow(/无效/);
    expect(request).toHaveBeenCalledWith("account/login/start", { type: "chatgpt" });
    expect(ensure.mock.calls.every(([id]) => id === "codex-default")).toBe(true);
  });

  it("reports a missing CLI without crashing the Host", async () => {
    const missing = manager(join(root, "missing"), { ...CODEX, command: join(root, "not-installed") });
    await expect(missing.ensure(PROFILE.id)).rejects.toThrow(/无法启动 Codex/);
    expect(missing.handle(PROFILE.id)).toBeNull();
  });

  it("waits for a planned stop before servicing concurrent picker requests", async () => {
    const m = manager(join(root, "refresh"));
    const starting = m.ensure(PROFILE.id);
    expect(m.hasPendingRequests(PROFILE.id)).toBe(true);
    const original = await starting;
    const listing = original.client.request("model/list", {} as never);
    expect(m.hasPendingRequests(PROFILE.id)).toBe(true);
    await listing;
    expect(m.hasPendingRequests(PROFILE.id)).toBe(false);
    const down = vi.fn();
    m.on("down", down);
    const stopping = m.stop(PROFILE.id);
    const [replacement, second] = await Promise.all([m.ensure(PROFILE.id), m.ensure(PROFILE.id)]);
    await stopping;
    expect(original.client.isOpen).toBe(false);
    expect(replacement).toBe(second);
    expect(m.handle(PROFILE.id)).toBe(replacement);
    expect(replacement.client.isOpen).toBe(true);
    expect(down).not.toHaveBeenCalled();
    await m.stopAll();
  }, 60_000);

  it("starts a server for a profile and reuses it", async () => {
    first = manager();
    handle = await first.ensure(PROFILE.id);
    expect(handle.port).toBeGreaterThanOrEqual(47940);
    expect(await first.ensure(PROFILE.id)).toBe(handle);

    const started = await handle.client.request("thread/start", { cwd: root, approvalPolicy: "never", sandbox: "read-only" } as never);
    expect(started.modelProvider).toBe("amo-mock");
    threadId = started.thread.id;
    expect((await runTurn(handle, threadId, "hello")).status).toBe("completed");
  }, 60_000);

  it("restarts a crashed server on the same port and token, and the thread resumes", async () => {
    const down = nextEvent(first, "down");
    const ready = nextEvent<CodexServerHandle>(first, "ready");
    first.killForTest(PROFILE.id);
    await down;
    const again = await ready;
    expect(again.port).toBe(handle.port);
    expect(again.token).toBe(handle.token);
    const resumed = await again.client.request("thread/resume", { threadId } as never);
    expect(resumed.modelProvider).toBe("amo-mock");
    expect((await runTurn(again, threadId, "after restart")).status).toBe("completed");
    handle = again;
  }, 60_000);

  it("lets a new Host adopt the running server instead of spawning another", async () => {
    const second = manager();
    const adopted = await second.ensure(PROFILE.id);
    expect(adopted.port).toBe(handle.port);
    const read = await adopted.client.request("thread/read", { threadId } as never);
    expect(read.thread.id).toBe(threadId);
    // Detaching closes the connection without treating it as a crash or killing the server.
    second.detachAll();
    expect(first.handle(PROFILE.id)?.client.isOpen).toBe(true);
  }, 60_000);

  it("stops the server and frees the port", async () => {
    await first.stopAll();
    expect(first.handle(PROFILE.id)).toBeNull();
    const probe = manager();
    // The adopted connection is gone, so a fresh ensure must spawn again on the saved port.
    const fresh = await probe.ensure(PROFILE.id);
    expect(fresh.port).toBe(handle.port);
    await probe.stopAll();
  }, 60_000);
});
