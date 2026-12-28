import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelProfile } from "@amo-studio/protocol";
import { startHostServer, type HostServer } from "../../http/server.js";
import { CodexRuntime } from "../../runtime/codex/codex-runtime.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { RuntimeRouter } from "../../runtime/runtime.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";

const profiles: ModelProfile[] = [
  { id: "gpt", label: "GPT", runtime: "codex", provider: null, model: null },
  { id: "relay", label: "中转", runtime: "codex", provider: "relay", model: null },
];
const card = { id: "one", title: "奖励", description: "恢复额度", status: "available", resetType: "codexRateLimits", grantedAt: 1_790_000_000, expiresAt: null };
const soon = { ...card, id: "two", expiresAt: Math.floor(Date.now() / 1000) + 86_400 };
const quota = (availableCount: number, credits: unknown[] | null) => ({
  rateLimits: { primary: { usedPercent: 81, windowDurationMins: 300, resetsAt: null }, secondary: null },
  rateLimitResetCredits: { availableCount, credits },
});
const path = "/api/usage/gpt/reset-credits";
let store: Store;
let servers: FakeServers;
let http: HostServer;
let runtime: CodexRuntime;

beforeEach(async () => {
  store = new Store(":memory:");
  servers = new FakeServers(profiles);
  runtime = new CodexRuntime({ store, servers, profiles });
  const service = new HostService(store, new RuntimeRouter(store, profiles, { codex: runtime }), profiles);
  http = await startHostServer({ service, token: "test", allowedOrigins: [] });
});

afterEach(async () => {
  await http.close();
  await servers.close();
  store.close();
});

const api = (url: string, body?: unknown) => fetch(http.url + url, {
  headers: { authorization: "Bearer test", "content-type": "application/json", connection: "close" },
  ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
});

describe("GPT 重置卡", () => {
  it("polls only the count, keeps it on a rolling update and never caches the card IDs", async () => {
    const { client } = await servers.ensure("gpt");
    const snapshot = await client.request("account/rateLimits/read", {});
    const request = vi.spyOn(client, "request").mockResolvedValueOnce(quota(4, null));
    expect(await (await api("/api/usage?refresh=1")).json()).toMatchObject([{ resetCreditCount: 4 }]);
    expect(request).toHaveBeenCalledWith("account/rateLimits/read", { excludeResetCreditDetails: true });
    client.emit("notification", { method: "account/rateLimits/updated", params: { rateLimits: snapshot.rateLimits } });
    expect(runtime.cachedUsage("gpt")).toMatchObject({ resetCreditCount: 4, windows: [{ usedPercent: 32 }, { usedPercent: 8 }] });
    request.mockResolvedValueOnce(quota(4, [card, { ...card, status: "redeemed" }, { ...card, expiresAt: 1 }, { ...card, resetType: "unknown" }, soon]));
    expect(await (await api(path)).json()).toMatchObject({ usage: { resetCreditCount: 4 }, credits: [
      { id: "two", expiresAt: new Date(soon.expiresAt * 1000).toISOString() },
      { id: "one", title: "奖励", description: "恢复额度", grantedAt: new Date(card.grantedAt * 1000).toISOString(), expiresAt: null },
    ] });
    expect(request).toHaveBeenLastCalledWith("account/rateLimits/read", { excludeResetCreditDetails: false });
    expect(JSON.stringify(runtime.cachedUsage("gpt"))).not.toContain("奖励");
    request.mockResolvedValueOnce(quota(0, []));
    expect(await runtime.usage("gpt", true)).toMatchObject({ resetCreditCount: 0 });
    expect(await runtime.usage("gpt", true)).not.toHaveProperty("resetCreditCount");
  });

  it("rejects a third-party profile and missing id, and never substitutes another card", async () => {
    expect((await api("/api/usage/relay/reset-credits")).status).toBe(400);
    expect((await api("/api/usage/relay/reset-credits/consume", { creditId: "one" })).status).toBe(400);
    expect((await api(path + "/consume", {})).status).toBe(400);
    expect(servers.handles.size).toBe(0);
    const { client } = await servers.ensure("gpt");
    const request = vi.spyOn(client, "request").mockResolvedValueOnce(quota(1, [soon]));
    expect(await (await api(path + "/consume", { creditId: "one" })).json()).toEqual({ outcome: "noCredit" });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("checks the selected card again, redeems only that id once and invalidates cached quota", async () => {
    const { client } = await servers.ensure("gpt");
    const request = vi.spyOn(client, "request").mockResolvedValueOnce(quota(2, [card, soon])).mockResolvedValueOnce({ outcome: "reset" });
    expect(await (await api(path + "/consume", { creditId: "one" })).json()).toEqual({ outcome: "reset" });
    expect(request.mock.calls).toEqual([
      ["account/rateLimits/read", { excludeResetCreditDetails: false }],
      ["account/rateLimitResetCredit/consume", { creditId: "one", idempotencyKey: expect.stringMatching(/^[a-f0-9-]{36}$/) }],
    ]);
    expect(runtime.cachedUsage("gpt")).toBeNull();
  });

  it("blocks concurrent confirmations and does not retry a lost redemption reply", async () => {
    const { client } = await servers.ensure("gpt");
    const request = vi.spyOn(client, "request").mockResolvedValueOnce(quota(2, [card, soon])).mockRejectedValueOnce(new Error("token_expired"));
    const first = runtime.consumeResetCredit("gpt", "one");
    await expect(runtime.consumeResetCredit("gpt", "two")).rejects.toThrow("正在使用");
    await expect(first).rejects.toThrow("token_expired");
    expect(request).toHaveBeenCalledTimes(2);
    expect(runtime.cachedUsage("gpt")).toBeNull();
  });
});
