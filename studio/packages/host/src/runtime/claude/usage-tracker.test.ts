import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountUsage, ModelProfile } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { Store } from "../../store/store.js";
import type { ClaudeAccounts } from "./accounts.js";
import { writeClaudeLogin } from "./claude-login.js";
import { quotaWindows } from "./claude-usage.js";
import { ClaudeUsageTracker } from "./usage-tracker.js";

let root: string;
let store: Store;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "amo-studio-test-usage-"));
  store = new Store(join(root, "studio.db"));
  writeClaudeLogin(store, "local");
});

afterEach(() => {
  vi.restoreAllMocks();
  store.close();
  removeTempDir(root);
});

const SUB: ModelProfile = { id: "claude-subscription", label: "Claude 订阅", runtime: "claude", provider: "anthropic", model: null };

function tracker(dir: string): ClaudeUsageTracker {
  const accounts = { homes: () => [{ id: "default", dir, explicit: false, current: true, label: "默认" }], currentId: () => "default", count: () => 1 } as unknown as ClaudeAccounts;
  return new ClaudeUsageTracker(store, { accounts, baseUrl: () => undefined });
}

describe("the subscription's usage", () => {
  it("asks for plan windows before the first turn, coalesces reads and preserves the last snapshot on failure", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(100_000);
    const accounts = { homes: () => [{ id: "a", current: true, identity: "user" }] } as unknown as ClaudeAccounts;
    const probe = vi.fn().mockResolvedValueOnce(quotaWindows({
      five_hour: { utilization: 1, resets_at: "2026-12-14T07:30:00+00:00" },
      seven_day: { utilization: 0, resets_at: null },
    })).mockRejectedValue(new Error("unsupported"));
    const usage = new ClaudeUsageTracker(store, { accounts, isolated: true, probe, baseUrl: () => { throw new Error("no token requests"); } });
    expect(usage.cached(SUB)).toMatchObject({ windows: [] });
    expect(probe).not.toHaveBeenCalled();
    const [first, concurrent] = await Promise.all([usage.usage(SUB, false), usage.usage(SUB, true)]);
    expect(first).toMatchObject({ note: null, windows: [{ label: "5 小时", usedPercent: 1, resetsAt: "2026-12-14T07:30:00.000Z" }, { label: "每周", usedPercent: 0 }] });
    expect(concurrent).toEqual(first);
    clock.mockReturnValue(129_999);
    expect(await usage.usage(SUB, true)).toEqual(first);
    expect(probe).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(130_000);
    const stale = await usage.usage(SUB, true);
    expect(stale).toEqual({ ...first, note: expect.stringContaining("暂未") });
    expect(usage.cached(SUB)).toEqual(stale);
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it("uses each official account's own directory and ignores stale results after a sign-in change", async () => {
    const homes = [{ id: "a", dir: "A", current: false, identity: "one", signedOut: false }, { id: "b", dir: "B", current: true, identity: "two", signedOut: false }];
    const accounts = { homes: () => [...homes] } as unknown as ClaudeAccounts;
    const probe = vi.fn(async (_profile: ModelProfile, home: { dir: string }) => quotaWindows({ five_hour: { utilization: home.dir === "A" ? 4 : 8 } }));
    const usage = new ClaudeUsageTracker(store, { accounts, isolated: true, probe, baseUrl: () => undefined });
    expect(await usage.usage(SUB, false)).toMatchObject([{ account: { id: "b" }, windows: [{ usedPercent: 8 }] }, { account: { id: "a" }, windows: [{ usedPercent: 4 }] }]);
    homes[0]!.identity = "new";
    homes[1]!.signedOut = true;
    expect(usage.cached(SUB)).toMatchObject([{ windows: [] }, { windows: [] }]);
    await usage.usage(SUB, false);
    expect(probe).toHaveBeenCalledTimes(3);
    expect(probe.mock.calls.at(-1)?.[1].dir).toBe("A");
  });

  it("falls back to session events if the CLI lacks usage support and keeps accounts separate", async () => {
    const accounts = { homes: () => [{ id: "a", label: "A", current: false }, { id: "b", label: "B", current: true }] } as unknown as ClaudeAccounts;
    const usage = new ClaudeUsageTracker(store, { accounts, isolated: true, probe: async () => [], baseUrl: () => { throw new Error("no account requests"); } });
    usage.record(`${SUB.id}|b`, { rateLimitType: "five_hour", utilization: 0.38 });
    usage.record("ch-12345678", { rateLimitType: "five_hour", utilization: 1 });
    const result = await usage.usage(SUB, true);
    expect(result).toMatchObject([{ account: { id: "b" }, windows: [{ usedPercent: 38 }] }, { account: { id: "a" }, windows: [], note: expect.stringContaining("Claude Code") }]);
    expect(usage.cached(SUB)).toEqual(result);
  });

  // R5-14 (2026-12-09): a key in Claude Code's settings (a third-party address, CC Switch) is not 「没登录」.
  it("says there is none to show when Claude Code runs on a key from its settings, and 没登录 only when there is neither", async () => {
    const note = async () => ((await tracker(root).usage(SUB, true)) as AccountUsage).note;
    expect(await note()).toBe("没找到本机 Claude Code 的登录：在终端运行 claude 登录一次");
    writeFileSync(join(root, "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://relay.example", ANTHROPIC_AUTH_TOKEN: "sk-relay" } }));
    expect(await note()).toBe("Claude Code 用的是 settings.json 里的 Key，不是官方账号的登录，没有订阅用量可看");
  });
});
