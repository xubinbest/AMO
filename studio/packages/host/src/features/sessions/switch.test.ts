import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { splitRoleUpdate, type ModelProfile, type Session } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { CLAUDE_BUILTIN_MODELS, CLAUDE_PERMISSIONS } from "../../runtime/choices.js";
import { ClaudeRuntime } from "../../runtime/claude/claude-runtime.js";
import { CodexRuntime } from "../../runtime/codex/codex-runtime.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { StaticCredentialReader } from "../../runtime/credentials.js";
import { CHANNELS_KEY, ChannelRegistry } from "../../runtime/channels.js";
import { PERSON, RuntimeRouter, STUDIO } from "../../runtime/runtime.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";

const A = { profileId: "codex-a", model: "fake-model" };
const B = { profileId: "ch-abcdef01", model: "fake-slow" };
const C = { profileId: "claude-c", model: "sonnet" };
const profiles: ModelProfile[] = [
  { id: A.profileId, label: "A", runtime: "codex", provider: null, model: null },
  { id: B.profileId, label: "B", runtime: "codex", provider: "provider-b", model: null },
  { id: C.profileId, label: "C", runtime: "claude", provider: "provider-c", model: null },
];

// Expose loaded servers so the real Codex runtime also goes through unsubscribe and rollback.
class SwitchServers extends FakeServers {
  handle(id: string) {
    return this.handles.get(id) ?? null;
  }
}

let root: string;
let store: Store;
let servers: SwitchServers;
let codex: CodexRuntime;
let claude: ClaudeRuntime;
let service: HostService;
let original: Session;

async function say(text: string) {
  const id = original.id;
  const completed = () => store.listItems(id).filter((i) => i.type === "turn" && i.state === "completed").length;
  const previous = completed();
  await service.sessions.sendMessage(id, text, [], [], { by: PERSON });
  await vi.waitFor(() => {
    expect(store.getSession(id)?.status).toBe("idle");
    expect(completed()).toBe(previous + 1);
  }, { interval: 10, timeout: 5_000 });
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "amo-studio-test-session-switch-"));
  store = new Store(join(root, "studio.db"));
  servers = new SwitchServers(profiles);
  codex = new CodexRuntime({ store, servers, profiles });
  const home = join(root, "claude");
  claude = new ClaudeRuntime({ store, profiles, providers: {}, credentials: new StaticCredentialReader({}), claudeHome: home, localClaudeHome: home });
  // No external CLI or login. For Claude we only need the permission catalog and a new native id.
  vi.spyOn(claude, "choices").mockResolvedValue({ profileId: C.profileId, models: CLAUDE_BUILTIN_MODELS, permissions: CLAUDE_PERMISSIONS, defaultPermission: "default", source: "builtin" });
  vi.spyOn(claude, "prepareSwitch").mockResolvedValue("native-claude");
  service = new HostService(store, new RuntimeRouter(store, profiles, { codex, claude }), profiles, { localClaudeHome: home, codexHome: join(root, "codex") });
  const task = store.createTask({ workspaceId: service.commonWorkspace().id, title: "导航" });
  original = await service.tasks.addSession(task.id, { profileId: A.profileId, title: "检查导航", options: { model: A.model, permission: "read-only" } });
  await say("起点是导航页");
});

afterEach(async () => {
  vi.restoreAllMocks();
  await claude.closeAll();
  await servers.close();
  store.close();
  removeTempDir(root);
});

const calls = (profileId: string, method: string) => servers.fakes.get(profileId)?.calls.filter((c) => c.method === method) ?? [];
const prompts = (profileId: string) => calls(profileId, "turn/start").map((c) => (c.params as { input: { text: string }[] }).input[0]!.text);

describe("会话切换渠道", () => {
  it("A → B → A 保留会话身份，首次发送带预览，切回恢复原线程并只补中间的消息", async () => {
    const { id, taskId, title, runtimeRef } = original;
    const switches = service.sessions.switches;
    const first = await switches.preview(id, B);
    expect(first.resume).toBe(false);
    expect(first.history).toContain("起点是导航页");
    expect(first.options).toMatchObject({ permission: "read-only", model: B.model });
    expect(calls(B.profileId, "thread/start")).toHaveLength(0);
    const second = await switches.confirm(id, { ...B, token: first.token });
    expect(second).toMatchObject({ id, taskId, title, profileId: B.profileId, options: first.options });
    expect(second.runtimeRef).not.toBe(runtimeRef);
    expect(calls(A.profileId, "thread/unsubscribe")).toHaveLength(1);
    expect(calls(B.profileId, "thread/start")).toHaveLength(1);
    expect(prompts(B.profileId)).toHaveLength(0);

    // A scripted reply avoids the fake server echoing the entire handoff as the assistant's own words.
    await say("检查侧栏 [[busy: 1]]");
    await say("再看快捷键");
    const sent = prompts(B.profileId);
    expect(sent).toHaveLength(2);
    expect(sent[0]).toContain(first.history);
    expect(sent[0]).toContain("检查侧栏");
    expect(sent[1]).not.toContain("起点是导航页");
    expect(store.listItems(id).flatMap((i) => i.type === "user" ? [splitRoleUpdate(i.text).text] : [])).toEqual(["起点是导航页", "检查侧栏 [[busy: 1]]", "再看快捷键"]);

    const back = await switches.preview(id, A);
    expect(back.resume).toBe(true);
    expect(back.history).toContain("检查侧栏");
    expect(back.history).toContain("再看快捷键");
    expect(back.history).not.toContain("起点是导航页");
    await switches.confirm(id, { ...A, token: back.token });
    expect(store.listSessions({ taskId: taskId! })).toMatchObject([{ id, title, profileId: A.profileId, runtimeRef }]);
    expect(calls(A.profileId, "thread/resume").some((c) => (c.params as { threadId: string }).threadId === runtimeRef)).toBe(true);
    await say("最后核对");
    expect(prompts(A.profileId).at(-1)).toContain(back.history);
  });

  it("目标渠道默认全部允许时，跨运行时也不能从只读升权", async () => {
    service.config.updateSettings({ modelPrefs: { [C.profileId]: { permission: "bypassPermissions" } } });
    const { id } = original;
    const preview = await service.sessions.switches.preview(id, C);
    expect(preview.options).toMatchObject({ model: C.model, permission: "plan" });
    await service.sessions.switches.confirm(id, { ...C, token: preview.token });
    expect(claude.prepareSwitch).toHaveBeenCalledWith(expect.objectContaining({ id, runtime: "claude", profileId: C.profileId, runtimeRef: null, options: preview.options }));
    expect(store.getSession(id)).toMatchObject({ runtime: "claude", runtimeRef: "native-claude", options: preview.options });
  });

  it("自动消息和命令不能发走交接记录，首条消息发送失败后重试仍会带上", async () => {
    const { id } = original;
    const preview = await service.sessions.switches.preview(id, B);
    await service.sessions.switches.confirm(id, { ...B, token: preview.token });
    await expect(service.sessions.sendMessage(id, "来源不详")).rejects.toMatchObject({ code: "conflict" });
    await expect(service.sessions.sendMessage(id, "自动继续", [], [], { by: STUDIO })).rejects.toMatchObject({ code: "conflict" });
    await expect(service.sessions.sendMessage(id, "/compact", [], [], { by: PERSON })).rejects.toMatchObject({ code: "conflict" });
    vi.spyOn(codex, "sendMessage").mockRejectedValueOnce(new Error("暂时断开"));
    await expect(service.sessions.sendMessage(id, "试一下", [], [], { by: PERSON })).rejects.toThrow(/暂时断开/);
    expect(prompts(B.profileId)).toHaveLength(0);
    await say("重新试一下");
    expect(prompts(B.profileId)[0]).toContain(preview.history);
    expect(service.sessions.switches.waiting(id)).toBe(false);
  });

  it("切换后路由成员地址变化，原预览不再授权首发，仍可安全切回", async () => {
    const { id, runtimeRef } = original;
    const switches = service.sessions.switches;
    service.options.channels = new ChannelRegistry({ kv: store, credentials: new StaticCredentialReader({}), builtins: [], codexProviders: {}, claudeProviders: {} });
    const sites = [{ id: "ch-11111111", kind: "codex", label: "甲", baseUrl: "https://a.test" }, { id: "ch-22222222", kind: "codex", label: "乙", baseUrl: "https://b.test" }];
    const write = () => store.setKv(CHANNELS_KEY, JSON.stringify([...sites, { id: B.profileId, kind: "codex", label: "组", route: { members: sites.map((s) => s.id), failover: true } }]));
    write();
    const preview = await switches.preview(id, B);
    expect(preview.sites.map((s) => s.baseUrl)).toEqual(["https://a.test", "https://b.test"]);
    await switches.confirm(id, { ...B, token: preview.token });
    sites[1]!.baseUrl = "https://c.test";
    write();
    await expect(service.sessions.sendMessage(id, "继续", [], [], { by: PERSON })).rejects.toThrow(/路由已变化/);
    expect(prompts(B.profileId)).toEqual([]);
    const back = await switches.preview(id, A);
    expect(back).toMatchObject({ resume: true, history: "" });
    expect((await switches.confirm(id, { ...A, token: back.token })).runtimeRef).toBe(runtimeRef);
    await say("留在原渠道");
    expect((await switches.preview(id, B)).resume).toBe(false);
  });

  it("切回后还没发新消息就离开，下一次交接不会漏掉未读记录，旧消息不能跨渠道重发", async () => {
    const { id } = original;
    const switches = service.sessions.switches;
    const initial = store.listItems(id).find((i) => i.type === "user")!;
    const change = async (target: typeof A) => switches.confirm(id, { ...target, token: (await switches.preview(id, target)).token });
    await change(B);
    await say("只在 B 讨论过的情况");
    await expect(service.sessions.resend(id, initial.id, { by: PERSON })).rejects.toThrow(/切换前/);
    await change(A);
    await change(B);
    await say("另一条补充");
    const back = await switches.preview(id, A);
    expect(back.history).toContain("只在 B 讨论过的情况");
    expect(back.history).toContain("另一条补充");
    expect(back.history).not.toContain("起点是导航页");
  });

  it("目标已准备好时预览失效，取消订阅，原绑定不变", async () => {
    const { id, runtimeRef } = original;
    const switches = service.sessions.switches;
    const { token } = await switches.preview(id, B);
    const prepare = codex.prepareSwitch.bind(codex);
    vi.spyOn(codex, "prepareSwitch").mockImplementationOnce(async (s) => {
      const result = await prepare(s);
      store.updateSession(id, { title: "刚刚变更" });
      return result;
    });
    await expect(switches.confirm(id, { ...B, token })).rejects.toThrow(/重新预览/);
    expect(calls(B.profileId, "thread/unsubscribe")).toHaveLength(1);
    expect(store.getSession(id)).toMatchObject({ runtimeRef, profileId: A.profileId });
    await say("保留原会话");
  });

  it("权限未显式指定时按 CLI 实际默认值，远程上限和新会话偏好均不能提权", async () => {
    store.updateSession(original.id, { options: { model: A.model } });
    service.config.updateSettings({ modelPrefs: { [A.profileId]: { permission: "full-auto" }, [B.profileId]: { permission: "full-auto" } } });
    vi.spyOn(service.remote.grants, "limitDelegation").mockReturnValue({ profileId: B.profileId, note: null, permission: "full-auto" });
    expect((await service.sessions.switches.preview(original.id, B)).options.permission).toBe("ask");
  });

  it("首条消息发出前收件箱不抢先投递，发出期间不能更改权限或再送一次", async () => {
    const { id } = original;
    const switches = service.sessions.switches;
    await switches.confirm(id, { ...B, token: (await switches.preview(id, B)).token });
    const held = await service.sessions.inbox.put(id, "收到后台通知");
    expect(held).toMatchObject({ delivered: false, waiting: 1 });
    expect(prompts(B.profileId)).toHaveLength(0);
    let finish!: () => void;
    const sending = switches.send(id, "手动发送", { by: PERSON }, async () => new Promise<void>((resolve) => { finish = resolve; }));
    try {
      expect(() => service.sessions.updateSessionOptions(id, { permission: "full-auto" })).toThrow(/正在发送/);
      await expect(service.sessions.sendMessage(id, "再次发送", [], [], { by: PERSON })).rejects.toThrow(/正在发送/);
      await expect(switches.preview(id, A)).rejects.toMatchObject({ code: "conflict" });
    } finally {
      finish();
      await sending;
    }
    await vi.waitFor(() => expect(prompts(B.profileId).at(-1)).toContain("收到后台通知"));
    expect(prompts(B.profileId).at(-1)).not.toContain("起点是导航页");
  });

  it("预览后换了型号或对话有更新，旧确认都不能释放原线程", async () => {
    const { id } = original;
    const { token } = await service.sessions.switches.preview(id, B);
    const release = vi.spyOn(codex, "releaseSwitch");
    await expect(service.sessions.switches.confirm(id, { ...B, model: A.model, token })).rejects.toThrow(/重新预览/);
    const refreshed = await service.sessions.switches.preview(id, B);
    await say("新增的私密内容");
    await expect(service.sessions.switches.confirm(id, { ...B, token: refreshed.token })).rejects.toThrow(/重新预览/);
    expect(release).not.toHaveBeenCalled();
    expect(store.getSession(id)?.profileId).toBe(A.profileId);
    expect(calls(B.profileId, "thread/start")).toHaveLength(0);
  });

  it("目标启动失败后仍能在原线程发消息，不注入未完成切换的历史", async () => {
    const { id, runtimeRef } = original;
    const { token } = await service.sessions.switches.preview(id, B);
    vi.spyOn(codex, "prepareSwitch").mockRejectedValueOnce(new Error("目标不可用"));
    await expect(service.sessions.switches.confirm(id, { ...B, token })).rejects.toThrow(/目标不可用/);
    expect(store.getSession(id)).toMatchObject({ runtimeRef, profileId: A.profileId, options: original.options });
    await say("留在原渠道");
    expect(prompts(A.profileId)).toHaveLength(2);
    expect(prompts(A.profileId).at(-1)).not.toContain("起点是导航页");
    expect(calls(A.profileId, "turn/start").at(-1)?.params).toMatchObject({ threadId: runtimeRef });
  });

  it("预览后开始运行，或已有终端共享，Host 拒绝切换", async () => {
    const { id } = original;
    const { token } = await service.sessions.switches.preview(id, B);
    store.updateSession(id, { status: "running" });
    await expect(service.sessions.switches.confirm(id, { ...B, token })).rejects.toMatchObject({ code: "conflict" });
    await expect(service.sessions.switches.preview(id, B)).rejects.toMatchObject({ code: "conflict" });
    store.updateSession(id, { status: "idle", writer: "terminal-shared" });
    await expect(service.sessions.switches.preview(id, B)).rejects.toMatchObject({ code: "read_only" });
    expect(calls(A.profileId, "thread/unsubscribe")).toHaveLength(0);
  });
});
