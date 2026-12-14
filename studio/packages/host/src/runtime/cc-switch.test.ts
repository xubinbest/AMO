import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SwitchCandidate } from "@amo-studio/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { importSwitch, previewSwitch, switchModelSource } from "./cc-switch.js";
import { listSiteModels } from "./site-models.js";
import { ChannelRegistry } from "./channels.js";
import { claudeEnv } from "./claude/claude-env.js";
import { StaticCredentialReader } from "./credentials.js";
import { BUILTIN_PROFILES, codexServerSpec } from "./profiles.js";

let root: string;
let file: string;
let db: DatabaseSync;
const url = "https://relay.example/v1";
function gpt(key: string, route = url) {
  return { auth: { OPENAI_API_KEY: key }, config: `model_provider = "custom"\nmodel = "mock-model"\nmodel_reasoning_effort = "high"\n[model_providers.custom]\nbase_url = "${route}"\nrequires_openai_auth = true\nwire_api = "responses"` };
}
function claude(key: string, field = "ANTHROPIC_AUTH_TOKEN") {
  return { env: { [field]: key, ANTHROPIC_BASE_URL: url, ANTHROPIC_MODEL: "mock-sonnet", ANTHROPIC_DEFAULT_HAIKU_MODEL: "mock-small" } };
}
function add(id: string, kind: string, name: string, config: unknown, current = 0, category = "custom") {
  db.prepare("INSERT OR REPLACE INTO providers VALUES (?,?,?,?,?,?)").run(id, kind, name, current, category, JSON.stringify(config));
}
function setup(credentials = new StaticCredentialReader({})) {
  const data = new Map<string, string>();
  const kv = { getKv: (k: string) => data.has(k) ? { value: data.get(k)! } : undefined, setKv: (k: string, v: string) => data.set(k, v) };
  const open = () => new ChannelRegistry({ kv, credentials, builtins: BUILTIN_PROFILES, codexProviders: {}, claudeProviders: {} });
  return { open, data, kv, credentials, registry: open() };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "amo-switch-"));
  file = join(root, "test.db");
  db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE providers(id TEXT, app_type TEXT, name TEXT, is_current INTEGER, category TEXT, settings_config TEXT, PRIMARY KEY (app_type,id))");
});
afterEach(() => {
  if (db.isOpen) db.close();
  rmSync(root, { recursive: true, force: true });
});

describe("one-time CC Switch import", () => {
  it("reads only the requested plan, stores only checked models and no longer needs the original database", async () => {
    const { registry, open, data } = setup();
    add("1", "codex", "A", gpt("demo-key-a"));
    add("2", "codex", "B", gpt("demo-key-b"));
    add("1", "claude", "C", claude("demo-key-c", "ANTHROPIC_API_KEY"));
    const [a, b, c] = previewSwitch(file, registry) as [SwitchCandidate, SwitchCandidate, SwitchCandidate];
    expect(c.suggestions).toEqual(["mock-small"]);
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ data: [{ id: "gpt-6.3-astra" }, { id: "other" }] }));
    try {
      expect(await listSiteModels(switchModelSource(file, registry, b.id))).toEqual(["gpt-6.3-astra", "other"]);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fetch).toHaveBeenCalledWith(`${url}/models`, expect.objectContaining({ headers: { accept: "application/json", authorization: "Bearer demo-key-b" } }));
      expect(data.size).toBe(0);
      expect(() => importSwitch(file, registry, [a.id, b.id], { [a.id]: ["mock-model"], [b.id]: [] })).toThrow(/至少选择/);
      expect(data.size).toBe(0);
      const result = importSwitch(file, registry, [a.id, b.id, c.id], { [a.id]: ["mock-model"], [b.id]: ["gpt-6.3-astra", "gpt-6.3-astra"], [c.id]: ["mock-sonnet"] });
      expect(result.added).toHaveLength(3);
      expect(() => switchModelSource(file, registry, b.id)).toThrow(/刷新/);
      db.close();
      rmSync(file);
      const copy = open();
      const channels = copy.list();
      expect(channels.map((ch) => ch.models)).toEqual([["mock-model"], ["gpt-6.3-astra"], ["mock-sonnet"]]);
      expect(channels[1]!.model).toBe("gpt-6.3-astra");
      expect(channels[2]!.smallModel).toBeNull();
      expect(copy.claudeProviders[channels[2]!.id]!.models!.map((m) => m.id)).toEqual(["mock-sonnet"]);
      await listSiteModels(copy.modelSource(channels[2]!.id));
      expect(fetch).toHaveBeenLastCalledWith(`${url}/models`, expect.objectContaining({ headers: { accept: "application/json", "x-api-key": "demo-key-c", "anthropic-version": "2023-06-01" } }));
      expect(JSON.stringify([channels, [...data], result])).not.toContain("demo-key");
    } finally {
      fetch.mockRestore();
    }
  });

  it("previews only Codex and Claude Code third parties, including inactive plans, without reading the vault", () => {
    const { registry, credentials, data } = setup();
    const read = vi.spyOn(credentials, "read");
    add("1", "codex", "Standard", gpt("demo-secret-1"), 1);
    add("2", "codex", "Fast", gpt("demo-secret-2"));
    add("3", "claude", "Team", claude("demo-secret-3"));
    for (const kind of ["claude", "codex", "claude-desktop", "gemini"]) add("4", kind, "not a relay", {}, 0, ["codex", "claude"].includes(kind) ? "official" : "custom");
    const preview = previewSwitch(file, registry);
    expect(preview.map((p) => [p.label, p.current, p.problem])).toEqual([["Standard", true, undefined], ["Fast", false, undefined], ["Team", false, undefined]]);
    expect(JSON.stringify(preview)).not.toMatch(/demo-secret|OPENAI_API_KEY|settings_config|ANTHROPIC_AUTH_TOKEN/);
    expect(read).not.toHaveBeenCalled();
    expect(data.size).toBe(0);
    expect(() => importSwitch(file, registry, [])).toThrow(/勾选/);
    expect(() => importSwitch(file, registry, ["not-an-id"])).toThrow(/勾选/);
  });

  it("copies only checked records, preserves routing and survives source changes, renames, restarts and source removal", () => {
    const { registry, credentials, data, open } = setup();
    add("1", "codex", "Standard", gpt("demo-secret-1"), 1);
    add("2", "codex", "Fast", gpt("demo-secret-2"));
    add("1", "claude", "Standard", claude("demo-secret-3"));
    add("2", "claude", "X", claude("demo-secret-4", "ANTHROPIC_API_KEY"));
    const before = db.prepare("SELECT * FROM providers").all();
    const selected = previewSwitch(file, registry);
    expect(selected[2]!.label).toBe("Standard（2）");
    const result = importSwitch(file, registry, [selected[1]!.id, selected[1]!.id]);
    expect(result.added.map((r) => r.label)).toEqual(["Fast"]);
    expect(registry.list()).toHaveLength(1);
    const other = importSwitch(file, registry, previewSwitch(file, registry).filter((r) => !r.problem).map((r) => r.id));
    expect(other.added).toHaveLength(3);
    expect(other.failed).toEqual([]);
    expect(db.prepare("SELECT * FROM providers").all()).toEqual(before);
    expect(JSON.stringify([other, result, registry.list(), registry.profiles, [...data.values()]])).not.toContain("demo-secret");
    registry.update(result.added[0]!.id, { label: "本地修改" });
    add("2", "codex", "Updated", gpt("rotated", "https://changed.example"), 1);
    expect(previewSwitch(file, registry).every((r) => r.problem === "已导入")).toBe(true);
    expect(() => importSwitch(file, registry, [selected[1]!.id])).toThrow(/刷新/);
    db.close();
    rmSync(file);
    const r = open();
    expect(r.list().every((c) => c.baseUrl === url && c.keySaved)).toBe(true);
    expect(r.list()[0]!.label).toBe("本地修改");
    const custom = r.profiles.filter((p) => p.custom);
    expect(new Set(custom.map((p) => p.credentialId)).size).toBe(4);
    for (const p of custom.slice(0, 2)) {
      expect(p).toMatchObject({ reasoningEffort: "high", model: "mock-model" });
      const spec = codexServerSpec(p, [p], credentials, { providers: r.codexProviders });
      expect(Object.values(spec.env)).toEqual([p.label === "本地修改" ? "demo-secret-2" : "demo-secret-1"]);
      expect(spec.configArgs.join(" ")).not.toContain("demo-secret-");
    }
    const env = (index: number) => claudeEnv(custom[index]!, r.claudeProviders, credentials, { dir: root, login: "token" }, { ANTHROPIC_API_KEY: "inherited", CLAUDE_CODE_OAUTH_TOKEN: "inherited" });
    expect(env(2)).toMatchObject({ ANTHROPIC_BASE_URL: url, ANTHROPIC_AUTH_TOKEN: "demo-secret-3", ANTHROPIC_DEFAULT_HAIKU_MODEL: "mock-small" });
    expect(env(2).ANTHROPIC_API_KEY).toBeUndefined();
    expect(env(3).ANTHROPIC_API_KEY).toBe("demo-secret-4");
    expect(env(3).ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(env(3).CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(() => previewSwitch(file, r)).toThrow(/未找到/);
  });

  it("rejects a changed route for the entire selection before writing, and never returns URL credentials", () => {
    const { registry } = setup();
    add("1", "codex", "One", gpt("demo-1"));
    add("2", "codex", "Two", gpt("demo-2"));
    const ids = previewSwitch(file, registry).map((c) => c.id);
    add("2", "codex", "Two", gpt("demo-2", "https://wrong.example"));
    expect(() => switchModelSource(file, registry, ids[1])).toThrow(/刷新/);
    expect(() => importSwitch(file, registry, ids)).toThrow(/刷新/);
    expect(registry.list()).toEqual([]);
    for (const route of ["https://api.openai.com/v1", "http://relay.example", "https://a:private@relay.example", "https://relay.example?key=private"]) {
      add("2", "codex", "Two", gpt("demo-2", route));
      const item = previewSwitch(file, registry).find((r) => r.label === "Two")!;
      expect(item.problem).toBeTruthy();
      expect(item.baseUrl).toBe("");
      expect(() => importSwitch(file, registry, [item.id])).toThrow(/刷新/);
    }
  });

  it("never stores proxy placeholders or OAuth logins and reports partial failures without leaking detail", () => {
    const { registry } = setup();
    add("1", "claude", "A", claude("PROXY_MANAGED"));
    add("2", "claude", "B", claude("sk-ant-oat01-example"));
    add("3", "claude", "C", claude("demo-secret-3"));
    const result = importSwitch(file, registry, previewSwitch(file, registry).map((r) => r.id));
    expect(result.failed.map((c) => c.label)).toEqual(["A", "B"]);
    expect(result.added.map((c) => c.label)).toEqual(["C"]);
    expect(JSON.stringify(result)).not.toMatch(/sk-ant|PROXY|demo-secret/);
  });

  it("rolls back the new credential if verification or metadata persistence fails", () => {
    add("1", "codex", "One", gpt("demo-secret"));
    for (const failure of ["read", "write"]) {
      const values: Record<string, string> = {};
      const credentials = new StaticCredentialReader(values);
      const { registry, kv } = setup(credentials);
      if (failure === "read") Object.assign(credentials, { readStored: () => null });
      else vi.spyOn(kv, "setKv").mockImplementation(() => { throw new Error("private path"); });
      const result = importSwitch(file, registry, [previewSwitch(file, registry)[0]!.id]);
      expect(result.added).toHaveLength(0);
      expect(result.failed).toHaveLength(1);
      expect(JSON.stringify(result)).not.toContain("private path");
      expect(values).toEqual({});
      expect(registry.list()).toEqual([]);
    }
  });
});
