import { expect, test } from "@playwright/test";
import type { ModelChannel, Session, StateSnapshot, Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

let studio: Studio | undefined;
test.afterEach(async () => {
  await studio?.close();
  studio = undefined;
});

const first = "先列出导入器的重试条件";

async function start(s: Studio, profileId = "codex-mock") {
  const ws = await s.api<Workspace>("POST", "/api/workspaces", { path: s.workspace("alpha") });
  const { session } = await s.api<{ session: Session }>("POST", "/api/tasks", { title: "调整导入器", workspaceId: ws.id, firstSession: { profileId, text: first } });
  await s.page.getByTestId("task-card").filter({ hasText: "调整导入器" }).click();
  await expect(s.page.getByTestId("msg-agent").last()).toContainText(`MOCK: ${first}`, { timeout: 60_000 });
  const current = async () => {
    const sameTask = (await s.api<StateSnapshot>("GET", "/api/state")).sessions.filter((x) => x.taskId === session.taskId);
    expect(sameTask.map((x) => x.id)).toEqual([session.id]);
    return sameTask[0]!;
  };
  const dialog = s.page.getByTestId("switch-channel-dialog");
  const profile = dialog.getByTestId("switch-channel-profile");
  const model = dialog.getByTestId("switch-channel-model");
  const mode = dialog.getByTestId("switch-channel-mode");
  const history = dialog.getByTestId("switch-channel-history");
  const submit = dialog.getByTestId("switch-channel-confirm");
  async function choose(profileId: string, modelId?: string) {
    await s.page.getByTestId("switch-model").click();
    await s.page.getByTestId("switch-channel").click();
    await expect(submit).toBeDisabled();
    await profile.selectOption(profileId);
    if (modelId) await model.selectOption(modelId);
    await expect(submit).toBeEnabled({ timeout: 30_000 });
  }
  async function confirm() {
    await submit.click();
    await expect(dialog).toHaveCount(0, { timeout: 30_000 });
  }
  async function send(text: string) {
    const composer = s.page.getByLabel("输入消息");
    await composer.fill(text);
    await composer.press("Enter");
    await expect(s.page.getByTestId("msg-agent").last()).toContainText(`MOCK: ${text}`, { timeout: 60_000 });
    await expect(s.page.getByTestId("msg-user").last().locator(".msg-text")).toHaveText(text);
  }
  return { current, dialog, profile, model, mode, history, choose, confirm, send };
}

// Both APIs can send the full transcript again. Inspect the actual block carrying this turn,
// not the mock's parsed lastUserText (it deliberately ignores old instructions).
function messageBody(body: Record<string, unknown>, text: string) {
  const messages = (body.messages ?? body.input) as { role: string; content: string | { text?: string }[] }[];
  return messages.filter((m) => m.role === "user").flatMap((m) => typeof m.content === "string" ? [m.content] : m.content.map((p) => p.text ?? "")).findLast((t) => t.includes(text));
}

test("channel switch: preview, cancel, switch to Claude and resume Codex with just the missing turns", async () => {
  studio = await launchStudio();
  const { mock, claudeMock, app, page } = studio;
  const { current, dialog, mode, history, choose, confirm, send } = await start(studio);
  const original = await current();
  expect(original.runtimeRef).toBeTruthy();
  await choose("claude-mock");
  await expect(history).toContainText(first);
  await dialog.getByRole("button", { name: "取消" }).click();
  await expect(dialog).toHaveCount(0);
  expect(await current()).toMatchObject({ profileId: original.profileId, runtimeRef: original.runtimeRef });

  await choose("claude-mock", "mock-claude-b");
  await expect(mode).toContainText("新建对话");
  await expect(mode).toContainText("mock-claude-b");
  await expect(history).toContainText(`MOCK: ${first}`);
  const toClaude = (await history.textContent())!;
  await screenshot(app, "studio", "channel-switch-preview", page);
  await confirm();
  expect(await current()).toMatchObject({ profileId: "claude-mock", runtime: "claude", options: { model: "mock-claude-b" } });
  expect(claudeMock!.requests.some((r) => JSON.stringify(r.body.messages ?? []).includes(first))).toBe(false);

  const second = "超时时最多重试三次";
  const third = "补一条离线场景的检查";
  await send(second);
  const sent = claudeMock!.requests.find((r) => r.tools.length && r.lastUserText.includes(second))!;
  expect(sent.body.model).toBe("mock-claude-b");
  expect(messageBody(sent.body, second)).toContain(toClaude);
  await send(third);
  const next = claudeMock!.requests.find((r) => r.tools.length && r.lastUserText.includes(third))!;
  expect(messageBody(next.body, third)).not.toContain(toClaude);

  await choose(original.profileId);
  await expect(mode).toContainText("恢复");
  await expect(history).toContainText(second);
  await expect(history).toContainText(third);
  await expect(history).not.toContainText(first);
  const back = (await history.textContent())!;
  await screenshot(app, "studio", "channel-switch-resume", page);
  await confirm();
  const last = "按这些条件整理检查清单";
  await send(last);
  expect(await current()).toMatchObject({ profileId: original.profileId, runtime: "codex", runtimeRef: original.runtimeRef });
  expect(messageBody(mock!.requests.find((r) => r.lastUserText.includes(last))!.body, last)).toContain(back);
  await expect(page.getByTestId("msg-user").locator(".msg-text")).toHaveText([first, second, third, last]);
  const forks = page.getByTestId("turn-fork");
  await expect(forks.first()).toBeDisabled();
  await expect(forks.first()).toHaveAttribute("title", /切换前/);
  await expect(forks.last()).toBeEnabled();
});

for (const target of ["claude-mock", "codex-mock"]) test(`channel switch: closing the test workbench after confirmation keeps the preview for the first human message to ${target}`, async () => {
  studio = await launchStudio();
  const { root } = studio;
  const { choose, confirm, history, current } = await start(studio, target === "claude-mock" ? "codex-mock" : "claude-mock");
  await choose(target);
  const preview = (await history.textContent())!;
  expect(preview).toContain(first);
  await confirm();
  const switched = await current();
  await studio.close({ keepData: true });
  studio = await launchStudio({ root });
  const { page } = studio;
  const requests = target === "claude-mock" ? studio.claudeMock!.requests : studio.mock!.requests;
  await page.getByTestId("task-card").filter({ hasText: "调整导入器" }).click();
  await expect(page.getByTestId("msg-user").locator(".msg-text")).toHaveText([first]);
  expect(requests.some((r) => JSON.stringify(r.body).includes(first))).toBe(false);
  const text = "重新打开后继续";
  const composer = page.getByLabel("输入消息");
  await composer.fill(text);
  await composer.press("Enter");
  await expect(page.getByTestId("msg-agent").last()).toContainText(`MOCK: ${text}`, { timeout: 30_000 });
  const sent = requests.find((r) => r.lastUserText.includes(text))!;
  expect(messageBody(sent.body, text)).toContain(preview);
  // An empty Codex thread may be recreated on the first send because it has no saved rollout yet.
  const session = (await studio.api<StateSnapshot>("GET", "/api/state")).sessions.find((s) => s.id === switched.id);
  expect(session?.profileId).toBe(target);
  expect(session?.runtimeRef).toBeTruthy();
  if (target === "claude-mock") expect(session?.runtimeRef).toBe(switched.runtimeRef);
});

test("channel switch: another Codex channel starts its own thread, including a route with a hidden member", async () => {
  studio = await launchStudio();
  const { mock, app, page } = studio;
  const line = (label: string, models: string[]) => studio!.api<ModelChannel>("POST", "/api/channels", { kind: "codex", label, model: "mock-model", models, key: "mock-key", baseUrl: mock!.baseUrl });
  const primary = await line("首选渠道", ["mock-model", "only-on-first"]);
  const backup = await line("备用渠道", ["mock-model"]);
  const group = await studio.api<ModelChannel>("POST", "/api/channels", { kind: "codex", label: "导入器路由", route: { members: [primary.id, backup.id], failover: true, timeoutSeconds: 60 } });
  await studio.api("PUT", `/api/profiles/${backup.id}/hidden`, { hidden: true });
  const { current, dialog, mode, model, profile, history, choose, confirm, send } = await start(studio);
  const original = await current();
  await choose(group.id);
  await expect(profile.locator(`option[value="${original.profileId}"]`)).toHaveCount(0);
  await expect(profile.locator(`option[value="${backup.id}"]`)).toHaveCount(0);
  await expect(dialog).toContainText("首选渠道、备用渠道");
  await expect(model.locator("option")).toHaveCount(1);
  await expect(model).toHaveValue("mock-model");
  await expect(mode).toContainText("新建对话");
  await expect(history).toContainText(first);
  await screenshot(app, "studio", "channel-switch-route", page);
  await confirm();
  const text = "整理重试流程";
  await send(text);
  const switched = await current();
  expect(switched).toMatchObject({ runtime: "codex", profileId: group.id });
  expect(switched.runtimeRef).toBeTruthy();
  expect(switched.runtimeRef).not.toBe(original.runtimeRef);
  expect(messageBody(mock!.requests.find((r) => r.lastUserText.includes(text))!.body, text)).toContain(first);
});
