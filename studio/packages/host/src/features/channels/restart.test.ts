import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { removeTempDir } from "@amo-studio/testkit";
import { ChannelRegistry } from "../../runtime/channels.js";
import { CodexRuntime } from "../../runtime/codex/codex-runtime.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { StaticCredentialReader } from "../../runtime/credentials.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";

it("refreshes a direct channel immediately but waits for a routed session to finish its approval and turn", async () => {
  const root = mkdtempSync(join(tmpdir(), "amo-studio-test-discovery-"));
  const store = new Store(join(root, "studio.db"));
  const channels = new ChannelRegistry({ kv: store, credentials: new StaticCredentialReader({}), builtins: [], codexProviders: {}, claudeProviders: {} });
  const add = (label: string, models: string[]) => channels.create({ kind: "codex", label, baseUrl: "https://relay.example/v1", key: "test-only", models });
  const models = ["fake-model", "gpt-6.3-astra"];
  const a = add("A", ["fake-model"]), b = add("B", models);
  const group = channels.create({ kind: "codex", label: "自动", route: { members: [a.id, b.id], failover: true, timeoutSeconds: 30 } });
  const profiles = channels.profiles;
  const servers = new FakeServers(profiles);
  const runtime = new CodexRuntime({ store, servers, profiles });
  const restarted: string[] = [];
  const service = new HostService(store, runtime, profiles, {
    commonDir: join(root, "common"), channels,
    restartProfileServer: async (id) => {
      runtime.invalidateModels(id);
      servers.handles.get(id)?.client.close();
      restarted.push(id);
      return true;
    },
  });
  try {
    const workspace = store.addWorkspace({ path: root, name: "ws" });
    const taskId = store.createTask({ title: "t", workspaceId: workspace.id }).id;
    const choices = () => runtime.choices(group.id);
    await choices();
    const s = await runtime.startSession({ workspace, taskId, topicId: null, profileId: group.id, text: "[[shell: cmd /c echo x]]" });
    await vi.waitFor(() => expect(store.getSession(s.id)?.status).toBe("awaiting-approval"));
    const saved = await service.channels.update(a.id, { models });
    expect(saved.note).toContain("空闲");
    expect(restarted).toEqual([a.id]);
    const approval = store.listItems(s.id).find((i) => i.type === "approval")!;
    await runtime.respondApproval(s.id, approval.approvalId, "accept");
    await vi.waitFor(() => expect(restarted).toEqual([a.id, group.id]), { timeout: 4000 });
    expect(store.getSession(s.id)?.status).toBe("idle");
    await choices();
    expect(servers.fakes.get(group.id)!.calls.filter((c) => c.method === "model/list")).toHaveLength(2);
    await runtime.sendMessage(s.id, "next");
    await vi.waitFor(() => expect(store.listItems(s.id).filter((i) => i.type === "turn" && i.state === "completed")).toHaveLength(2));
  } finally {
    service.channels.stop();
    await servers.close();
    store.close();
    removeTempDir(root);
  }
});
