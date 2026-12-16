import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query, type Query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { expect, it, vi } from "vitest";
import { saveSessionChannels } from "../../core/session-channels.js";
import { withSwitchHistory } from "../../core/switch-history.js";
import { Store } from "../../store/store.js";
import { StaticCredentialReader } from "../credentials.js";
import { ClaudeRuntime } from "./claude-runtime.js";

vi.mock("@anthropic-ai/claude-agent-sdk", async (original) => ({ ...await original<typeof import("@anthropic-ai/claude-agent-sdk")>(), query: vi.fn() }));
vi.mock("./executable.js", () => ({ requireClaudeCode: () => "mock-cli" }));

it.each(["init", "permission", "exit"])("keeps the handoff on Claude %s failure and retries with the requested mode", async (failure) => {
  const root = mkdtempSync(join(tmpdir(), "amo-claude-switch-"));
  const store = new Store(":memory:");
  const profile = { id: "claude-mock", runtime: "claude" as const, label: "Mock", provider: "mock", model: null, credentialId: "mock" };
  const runtime = new ClaudeRuntime({ store, profiles: [profile], providers: { mock: {} }, credentials: new StaticCredentialReader({ mock: "mock-key" }), claudeHome: root, localClaudeHome: root });
  const received: SDKUserMessage[] = [];
  const setPermissionMode = vi.fn(async (mode: string) => {
    if (mode !== "plan") throw new Error("unexpected mode");
    if (failure === "permission" && attempt === 1) throw new Error("permission refused");
  });
  let attempt = 0;
  vi.mocked(query).mockImplementation(({ prompt }) => {
    ++attempt;
    return {
      initializationResult: async () => {
        if (failure === "init" && attempt === 1) throw new Error("startup failed");
      },
      setPermissionMode,
      close() {},
      async *[Symbol.asyncIterator]() {
        for await (const m of prompt as AsyncIterable<SDKUserMessage>) {
          if (failure === "exit" && attempt === 1) throw new Error("CLI died before accepting the prompt");
          received.push(m);
          yield { type: "command_lifecycle", state: "started", command_uuid: m.uuid };
        }
      },
    } as unknown as Query;
  });
  try {
    const workspace = store.addWorkspace({ path: root, name: "ws" });
    const taskId = store.createTask({ title: "t", workspaceId: workspace.id }).id;
    const { id } = await runtime.startSession({ taskId, topicId: null, profileId: profile.id, workspace, title: "switch", options: { permission: "plan" } });
    saveSessionChannels(store, id, { parked: [], retired: [], pending: { history: "previous", seen: 0, fresh: true, destination: profile.id } });
    const text = withSwitchHistory("previous", "continue");
    await expect(runtime.sendMessage(id, text)).rejects.toThrow(/尚未发送|接收消息时退出/);
    expect(received).toEqual([]);
    if (failure !== "exit") expect(store.listItems(id).some((i) => i.type === "user" || i.type === "turn")).toBe(false);
    await expect(runtime.sendMessage(id, text)).resolves.toEqual({ mode: "start" });
    expect(setPermissionMode).toHaveBeenLastCalledWith("plan");
    expect(received).toMatchObject([{ message: { content: text } }]);
  } finally {
    await runtime.closeAll();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
