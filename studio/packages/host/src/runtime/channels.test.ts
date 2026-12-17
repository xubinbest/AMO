import { describe, expect, it } from "vitest";
import type { ModelProfile } from "@amo-studio/protocol";
import { CHANNELS_KEY, ChannelRegistry } from "./channels.js";
import { StaticCredentialReader } from "./credentials.js";
import { codexServerSpec, type CodexProviderDef } from "./profiles.js";
import { claudeEnv, type ClaudeProviderDef } from "./claude/claude-env.js";

function kv() {
  const m = new Map<string, string>();
  return { getKv: (k: string) => (m.has(k) ? { value: m.get(k)! } : undefined), setKv: (k: string, v: string) => m.set(k, v) };
}

const BUILTINS: ModelProfile[] = [
  { id: "codex-default", label: "GPT", runtime: "codex", provider: null, model: null },
  { id: "claude-glm", label: "GLM", runtime: "claude", provider: "glm", model: "glm-5.3[1m]", credentialId: "glm-5.2" },
];

function registry(secrets: Record<string, string> = {}) {
  const store = kv();
  const credentials = new StaticCredentialReader(secrets);
  const codexProviders: Record<string, CodexProviderDef> = {};
  const claudeProviders: Record<string, ClaudeProviderDef> = { glm: { baseUrl: "https://glm.example" } };
  const r = new ChannelRegistry({ kv: store, credentials, builtins: BUILTINS, codexProviders, claudeProviders, builtinBalance: { "claude-glm": { baseUrl: "https://glm.example", config: { template: "general" } } } });
  return { r, store, credentials, codexProviders, claudeProviders };
}

describe("ChannelRegistry", () => {
  it("upgrades the old default once and preserves custom timeouts, including a newly selected 30", () => {
    const { r, store } = registry();
    const members = ["A", "B"].map((label) => r.create({ kind: "codex", label, baseUrl: "https://relay.example/v1", key: "test-key", models: ["relay"] }).id);
    const [a, b] = [30, 45].map((timeoutSeconds) => r.create({ kind: "codex", label: "组" + timeoutSeconds, route: { members, timeoutSeconds, failover: true } }).id);
    const channels = JSON.parse(store.getKv(CHANNELS_KEY)!.value);
    for (const channel of channels) delete channel.routeTimeoutSet;
    store.setKv(CHANNELS_KEY, JSON.stringify(channels));
    expect(r.get(a!).route?.timeoutSeconds).toBe(60);
    expect(r.get(b!).route?.timeoutSeconds).toBe(45);
    r.update(a!, { route: { members, failover: true, timeoutSeconds: 30 } });
    expect(r.get(a!).route?.timeoutSeconds).toBe(30);
  });

  it("restarts every affected group when discovery changes without changing the default model", () => {
    const { r } = registry();
    const add = (label: string, models: string[]) => r.create({ kind: "codex", label, baseUrl: "https://relay.example/v1", key: "test-only", models });
    const mixed = ["relay", "gpt-6.3-astra"];
    const a = add("A", ["relay"]), b = add("B", mixed), c = add("C", mixed), d = add("D", ["relay"]);
    const group = (other: string) => r.create({ kind: "codex", label: "组" + other, route: { members: [a.id, other], failover: true, timeoutSeconds: 30 } });
    const ab = group(b.id), ac = group(c.id);
    group(d.id);
    expect(r.update(a.id, { models: mixed })).toMatchObject({ routingChanged: true, routesToRestart: [ab.id, ac.id] });
    expect(r.update(a.id, { models: [...mixed, "extra"] })).toMatchObject({ routingChanged: false, routesToRestart: [] });
    expect(r.update(ab.id, { route: { ...ab.route!, members: [a.id, d.id] } }).routingChanged).toBe(true);
    expect(r.update(a.id, { models: ["relay"] })).toMatchObject({ routingChanged: true, routesToRestart: [ac.id] });
  });

  it("routes only through distinct direct Codex channels and maintains their shared model list", () => {
    const { r, store, credentials, codexProviders } = registry();
    const input = { kind: "codex" as const, baseUrl: "https://example.org/v1", key: "mock-direct-only" };
    const a = r.create({ ...input, label: "A", models: ["a", "shared"] });
    const b = r.create({ ...input, label: "B", models: ["shared", "b"] });
    const group = (members: string[]) => r.create({ kind: "codex", label: "自动", route: { members, failover: true, timeoutSeconds: 30 } });
    expect(() => group([a.id, a.id])).toThrow(/不同/);
    expect(() => group([a.id, "codex-default"])).toThrow(/直连/);
    const c = group([a.id, b.id]);
    expect(c.models).toEqual(["shared"]);
    expect(() => r.update(a.id, { models: ["a"] })).toThrow(/共同型号/);
    expect(() => r.remove(b.id)).toThrow(/自动/);
    expect(() => r.update(c.id, { route: { ...c.route!, members: [a.id, c.id] } })).toThrow(/直连/);
    r.update(a.id, { models: ["b"] });
    const restored = new ChannelRegistry({ kv: store, credentials, builtins: BUILTINS, codexProviders, claudeProviders: {} });
    const profile = restored.profiles.find((p) => p.id === c.id)!;
    expect(profile.selectedModels).toEqual(["b"]);
    const spec = codexServerSpec(profile, [profile], credentials, { providers: codexProviders, route: { baseUrl: "http://localhost/group", key: "local-only" } });
    expect(Object.values(spec.env)).toEqual(["local-only"]);
    expect(JSON.stringify(spec.configArgs)).not.toContain("local-only");
  });

  it("keeps a DeepSeek relay on its own key, model list and balance site", () => {
    const { r } = registry();
    const input = { kind: "dsh" as const, label: "DS", baseUrl: "https://example.org/anthropic", key: "test-key", models: ["site/pro"] };
    expect(() => r.create({ ...input, key: "" })).toThrow(/Key/);
    expect(() => r.create({ ...input, keyFrom: "dxx" })).toThrow(/单独填写 Key/);
    expect(() => r.create({ ...input, baseUrl: "http://relay.example" })).toThrow(/HTTPS/);
    expect(() => r.create({ ...input, models: [] })).toThrow(/至少选择/);
    expect(() => r.create({ ...input, balance: { template: "deepseek" } })).toThrow(/官方余额/);
    expect(() => r.create({ ...input, balance: { template: "general", url: "https://other.example" } })).toThrow(/同源/);
    const c = r.create({ ...input, imageModels: ["site/pro"] });
    expect(r.update(c.id, { models: ["deepseek-flash", "site/pro"] }).channel.imageModels).toEqual(["deepseek-flash", "site/pro"]);
    expect(r.update(c.id, { models: ["site/pro"] }).channel.imageModels).toEqual(["site/pro"]);
    expect(r.profiles.find((p) => p.id === c.id)?.selectedModels).toEqual(["deepseek-official/site/pro"]);
    expect(() => r.update(c.id, { models: [] })).toThrow(/至少选择/);
    expect(() => r.update(c.id, { keyFrom: "dxx" })).toThrow(/单独填写 Key/);
    expect(() => r.update(c.id, { balance: { template: "custom", url: "https://other.example/balance", remainingPath: "balance" } })).toThrow(/同源/);
    r.update(c.id, { accessToken: "test-token", balance: { template: "newapi", userId: "1" } });
    expect(() => r.update(c.id, { baseUrl: "https://other.example" })).toThrow(/重新填写 Key/);
    expect(r.balanceOf(c.id)).toMatchObject({ key: "test-key", accessToken: "test-token", sameOrigin: true });
    r.update(c.id, { baseUrl: "https://other.example", key: "other-key" });
    expect(r.balanceOf(c.id)).toMatchObject({ key: "other-key", accessToken: null, sameOrigin: true });
  });

  it("keeps the built-in catalog on older DeepSeek channels and blocks unsafe old balance configurations", () => {
    const { r, store } = registry();
    const c = r.create({ kind: "dsh", label: "old", baseUrl: "https://relay.example", key: "test-key", model: "deepseek-flash" });
    const stored = JSON.parse(store.getKv(CHANNELS_KEY)!.value);
    stored[0].models = [];
    stored[0].balance = { template: "general", url: "https://other.example" };
    store.setKv(CHANNELS_KEY, JSON.stringify(stored));
    expect(r.balanceOf(c.id)).toBeNull();
    expect(r.update(c.id, { label: "legacy", balance: null, models: [] }).channel).toMatchObject({ models: [], model: "deepseek-flash", keySaved: true });
    expect(r.dshProviders[c.id]?.models).toBeUndefined();
    expect(r.update(c.id, { models: ["custom/one"] }).channel).toMatchObject({ models: ["custom/one"], model: null });
    expect(() => r.update(c.id, { models: [] })).toThrow(/至少选择/);
  });

  it("lets a legacy channel opt into a persistent list, without resetting its key or bringing aliases back", () => {
    const { r, store, credentials } = registry();
    const ch = r.create({ kind: "claude", baseUrl: "https://relay.example", label: "API", model: "old", key: "test-only" });
    expect(ch.models).toBeUndefined();
    expect(r.update(ch.id, { models: ["other", "old", "other"] }).channel).toMatchObject({ model: "old", models: ["other", "old"] });
    expect(r.update(ch.id, { models: ["other"] }).channel.model).toBe("other");
    expect(() => r.update(ch.id, { models: [] })).toThrow(/至少选择/);
    expect(() => r.update(ch.id, { models: ["not valid"] })).toThrow(/空格/);
    expect(() => r.update(ch.id, { models: Array.from({ length: 31 }, (_, n) => String(n)) })).toThrow(/最多/);
    const again = new ChannelRegistry({ kv: store, credentials, builtins: BUILTINS, codexProviders: {}, claudeProviders: {} });
    expect(again.get(ch.id)).toMatchObject({ model: "other", models: ["other"], keySaved: true });
    expect(again.profiles.at(-1)?.selectedModels).toEqual(["other"]);
    expect(again.claudeProviders[ch.id]!.models!.map((m) => m.id)).toEqual(["other"]);
  });

  it("adds a Codex channel to the very profile list and provider table the runtimes hold", () => {
    const { r, codexProviders, credentials } = registry();
    const list = r.profiles;
    const c = r.create({ kind: "codex", label: "中转 GPT", baseUrl: "https://relay.example/v1/", model: "gpt-5.6-sol", key: "sk-relay" });
    expect(c).toMatchObject({ kind: "codex", baseUrl: "https://relay.example/v1", keySaved: true, keyFrom: null });
    expect(r.profiles).toBe(list);
    const p = list.find((x) => x.id === c.id)!;
    expect(p).toMatchObject({ runtime: "codex", provider: `amo-${c.id}`, model: "gpt-5.6-sol", custom: true });
    expect(codexProviders[`amo-${c.id}`]).toMatchObject({ baseUrl: "https://relay.example/v1", wireApi: "responses" });
    expect(credentials.read(p.credentialId!)).toBe("sk-relay");
    // The app-server launch picks it up: provider, base URL and the key through its env var only.
    const spec = codexServerSpec(p, list, credentials, { providers: codexProviders });
    expect(spec.configArgs.join(" ")).toContain(`model_providers.amo-${c.id}.base_url="https://relay.example/v1"`);
    expect(spec.configArgs.join(" ")).not.toContain("sk-relay");
    expect(Object.values(spec.env)).toContain("sk-relay");
  });

  it("a Claude channel routes Claude Code: base URL, key variable, model and the quick model", () => {
    const { r, claudeProviders, credentials } = registry();
    const c = r.create({ kind: "claude", label: "中转 Claude", baseUrl: "https://cc.example/api", model: "claude-opus-5-5", smallModel: "claude-haiku-5-5", claudeAuth: "x-api-key", key: "sk-cc" });
    const p = r.profiles.find((x) => x.id === c.id)!;
    const env = claudeEnv(p, claudeProviders, credentials, { dir: "C:/tmp/home", login: "token" }, {});
    expect(env).toMatchObject({ ANTHROPIC_BASE_URL: "https://cc.example/api", ANTHROPIC_API_KEY: "sk-cc", ANTHROPIC_MODEL: "claude-opus-5-5", ANTHROPIC_DEFAULT_HAIKU_MODEL: "claude-haiku-5-5" });
    expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(claudeProviders[c.id]!.models![0]!.id).toBe("claude-opus-5-5");
  });

  it("reuses old AMO's DXX key without writing it, and edits report a routing change", () => {
    const { r, credentials } = registry({ dxx: "sk-dxx" });
    const c = r.create({ kind: "codex", label: "GPT-Dxx", baseUrl: "https://gorilla-api.dxxapi.com", keyFrom: "dxx" });
    expect(c).toMatchObject({ keyFrom: "dxx", keySaved: true });
    expect(r.profiles.find((x) => x.id === c.id)!.credentialId).toBe("dxx");
    expect(r.update(c.id, { label: "DXX" }).routingChanged).toBe(true);
    expect(r.update(c.id, { balance: { template: "general" } }).routingChanged).toBe(false);
    r.remove(c.id);
    expect(credentials.read("dxx")).toBe("sk-dxx");
    expect(r.profiles.some((x) => x.id === c.id)).toBe(false);
    expect(() => r.create({ kind: "codex", label: "x", baseUrl: "https://x.example", keyFrom: "glm-5.2" })).toThrow(/不能沿用/);
  });

  it("hides any profile from the pickers, but never the last visible one", () => {
    const { r } = registry();
    r.setHidden("codex-default", true);
    expect(r.profiles.find((p) => p.id === "codex-default")!.hidden).toBe(true);
    expect(() => r.setHidden("claude-glm", true)).toThrow(/至少要留一个/);
    r.setHidden("codex-default", false);
    expect(r.profiles.find((p) => p.id === "codex-default")!.hidden).toBeUndefined();
  });

  it("checks what it is given and survives a restart", () => {
    const { r, store, credentials } = registry();
    expect(() => r.create({ kind: "codex", label: "", baseUrl: "https://x.example" })).toThrow(/名字/);
    expect(() => r.create({ kind: "codex", label: "a", baseUrl: "ftp://x" })).toThrow(/http/);
    expect(() => r.create({ kind: "codex", label: "a", baseUrl: "https://x.example", model: "two words" })).toThrow(/空格/);
    expect(() => r.create({ kind: "claude", label: "a", baseUrl: "https://x.example", balance: { template: "custom" } })).toThrow(/查询地址/);
    const c = r.create({ kind: "claude", label: "a", baseUrl: "https://x.example", key: "k", balance: { template: "newapi", userId: "7" }, accessToken: "t" });
    expect(c.accessTokenSaved).toBe(true);
    const again = new ChannelRegistry({ kv: store, credentials, builtins: BUILTINS, codexProviders: {}, claudeProviders: {} });
    expect(again.profiles.map((p) => p.id)).toEqual(["codex-default", "claude-glm", c.id]);
    expect(again.balanceOf(c.id)).toMatchObject({ key: "k", accessToken: "t", config: { template: "newapi", userId: "7" } });
    // Built-in balance queries read the profile's own key.
    expect(registry({ "glm-5.2": "g" }).r.balanceOf("claude-glm")).toMatchObject({ key: "g" });
  });

  it("the built-in DeepSeek's balance is asked the way it signs in: the desktop app's account, or the key (2026-11-09)", () => {
    const dsh: ModelProfile = { id: "dsh-deepseek", label: "DeepSeek", runtime: "dsh", provider: null, model: null, credentialId: "dsh-key" };
    const make = (secrets: Record<string, string>, auth?: "account" | "key") => {
      const store = kv();
      if (auth) store.setKv("settings:dsh-auth", auth);
      return new ChannelRegistry({ kv: store, credentials: new StaticCredentialReader(secrets), builtins: [dsh], codexProviders: {}, claudeProviders: {}, builtinBalance: { "dsh-deepseek": { baseUrl: "https://api.deepseek.com", config: { template: "deepseek" } } }, dshAccountFile: "C:/x/.credentials.yaml" });
    };
    const account = { config: { template: "deepseek-account" }, key: null, accountFile: "C:/x/.credentials.yaml" };
    const key = { config: { template: "deepseek" }, key: "sk" };
    expect(make({ "dsh-key": "sk" }, "account").balanceOf("dsh-deepseek")).toMatchObject(account);
    expect(make({ "dsh-key": "sk" }, "key").balanceOf("dsh-deepseek")).toMatchObject(key);
    // Not chosen: the key when one is saved, else the account (as the sessions do).
    expect(make({ "dsh-key": "sk" }).balanceOf("dsh-deepseek")).toMatchObject(key);
    expect(make({}).balanceOf("dsh-deepseek")).toMatchObject(account);
  });

  // R5-11: a token over the Credential Manager's 2560 bytes is refused before anything is saved, the key included.
  it("refuses a key or token too long for the Credential Manager before saving either, saying how long it is", () => {
    const { r, credentials } = registry();
    expect(() => r.create({ kind: "claude", label: "长", baseUrl: "https://x.example", key: "k", accessToken: "t".repeat(3000) })).toThrow(`令牌太长了，${process.platform === "darwin" ? "超过 Studio 的长度限制" : "存不进 Windows 凭据管理器"}：一条最多 2560 字节，你粘进来的有 3000 字节`);
    expect(() => r.create({ kind: "claude", label: "长", baseUrl: "https://x.example", key: "k".repeat(2561) })).toThrow("Key 太长了");
    expect(r.list()).toEqual([]);
    expect(Object.values((credentials as unknown as { secrets: Record<string, string> }).secrets)).toEqual([]);
  });
});
