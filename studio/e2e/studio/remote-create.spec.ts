import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import type { ModelProfile, RemoteState, Session, SessionItem, Task, Topic, Workspace } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { packedApp } from "../support/packed.js";
import { routeOnce } from "../support/routes.js";
import { launchStudio, screenshot, studioRoot, type Studio } from "../support/studio.js";

// 远程创建 (plans/done/remote-page-and-new-task.md 4.1, 2026-10-29): two Studios on this machine (each its own AMO_HOME and
// data, the mock model), paired through a relay service started here — never the team server. A ticks 远端允许的模型 and
// 远端允许的项目 in 远程 → 远程设置 (before that, B's new-task page says where to tick); B opens 新任务, switches to
// 「在别的设备上」 (the device card's 「在它上面新建任务」 does it with A picked), picks a topic — its one allowed project
// comes with it — types the first sentence, Enter: the task is made on A in that topic and project, granted to B, its
// session runs on A, and B's page opens the copy.

const relay = (await import(pathToFileURL(join(studioRoot, "packages", "relay", "dist", "index.js")).href)) as typeof import("../../packages/relay/src/index.js");
// The signed Mac app reads Keychain entries through its own helper. Seed them with the same identity.
const accountDir = packedApp && process.platform === "darwin"
  ? join(packedApp, "AMO Studio.app", "Contents", "Resources", "app", "node_modules", "@amo-studio", "account")
  : join(studioRoot, "packages", "account");
const account = (await import(pathToFileURL(join(accountDir, "dist", "index.js")).href)) as typeof import("../../packages/account/src/index.js");

let root = "";
let store: InstanceType<typeof relay.RelayStore> | undefined;
let server: Awaited<ReturnType<typeof relay.startRelayServer>> | undefined;
const studios: Studio[] = [];
const homes: string[] = [];

test.afterEach(async () => {
  for (const s of studios.splice(0)) await s.close().catch(() => undefined);
  // Test accounts on macOS keep their credentials outside the temporary home, in Keychain.
  for (const dir of homes.splice(0)) await account.logout({ env: { AMO_HOME: dir } });
  await server?.close();
  store?.close();
  server = undefined;
  store = undefined;
  if (root) removeTempDir(root);
  root = "";
});

async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, what: string, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

/** The top bar's 「远程」 → the 远程 dialog. */
async function openRemote(page: Page) {
  await page.getByTestId("topbar-remote").click();
  const remote = page.getByRole("dialog", { name: "远程", exact: true });
  await expect(remote).toBeVisible();
  return remote;
}

/** Two Studios through a relay in this process, of two accounts (A 台式机, B 笔记本), B paired with A (A allowed it). */
async function twoPaired(): Promise<{ a: Studio; b: Studio }> {
  root = mkdtempSync(join(tmpdir(), "amo-remote-create-e2e-"));
  store = new relay.RelayStore(join(root, "relay", "relay.db"));
  server = await relay.startRelayServer({ store, host: "127.0.0.1", port: 0, name: "测试组" });
  const home = async (name: string, key: string, device: string) => {
    const dir = join(root, `home-${name}`);
    await account.saveAccount({ server: server!.url, name, key }, { env: { AMO_HOME: dir } });
    homes.push(dir);
    account.setDeviceName(device, { env: { AMO_HOME: dir } });
    return dir;
  };
  const a = await launchStudio({ env: { AMO_HOME: await home("台式机的我", store!.register("台式机的我", "pw-aaaa").key, "A 台式机") } });
  studios.push(a);
  const b = await launchStudio({ env: { AMO_HOME: await home("笔记本的我", store!.register("笔记本的我", "pw-bbbb").key, "B 笔记本") } });
  studios.push(b);
  // 远程 is off until turned on (2026-10-30).
  await Promise.all([a, b].map((x) => x.api("PUT", "/api/remote/enabled", { enabled: true })));
  await until(() => b.api<RemoteState>("GET", "/api/remote"), (s) => s.connection.state === "online", "B online");
  await until(() => a.api<RemoteState>("GET", "/api/remote"), (s) => s.connection.state === "online", "A online");
  await b.api("POST", "/api/remote/pair", { account: "台式机的我" });
  const asked = await until(() => a.api<RemoteState>("GET", "/api/remote"), (s) => s.incoming.length === 1, "A sees the pairing request");
  await a.api("POST", `/api/remote/requests/${asked.incoming[0]!.id}/answer`, { allow: true });
  await until(() => b.api<RemoteState>("GET", "/api/remote"), (s) => s.peers[0]?.online === true, "B sees A online");
  return { a, b };
}

test("remote project root: B selects a nested folder inside A’s root, with approval and a private grant", async () => {
  test.setTimeout(120_000);
  const { a, b } = await twoPaired();
  const parent = realpathSync.native(a.workspace("TeamProjects"));
  const assets = a.workspace(join("TeamProjects", "场景 Demo", "素材"));
  a.workspace(join("TeamProjects", "工具"));
  writeFileSync(join(parent, "项目说明.md"), "只保留在远端");
  writeFileSync(join(parent, "场景 Demo", "美术清单.txt"), "");
  // Even with a valid fallback, a pending project must not accidentally send the task to the common folder.
  await a.api("PUT", "/api/remote/allowed-projects", { workspaceIds: [], common: true });
  await a.api("PUT", "/api/remote/allowed", { profiles: ["codex-mock"], defaultProfile: null, permission: null });
  const remote = await openRemote(a.page);
  await remote.getByTestId("remote-settings-open").click();
  const settings = a.page.getByTestId("project-settings");
  if (process.platform === "darwin") {
    await a.app.evaluate((_, answer) => {
      Object.assign(globalThis, { __amoPickDirectory: { started: [], answer } });
    }, parent);
    await settings.getByTestId("project-root-choose").click();
  } else {
    await a.api("PUT", "/api/remote/project-root", { root: parent, folders: [], peers: [] });
  }
  await expect(settings.getByTestId("project-root")).toHaveText(parent);
  await settings.getByTestId("project-permission").selectOption("confirm");
  await expect(settings.getByTestId("project-browse")).not.toBeChecked();
  await settings.getByTestId("project-browse").check();
  await settings.getByTestId("project-root-save").click();
  await expect(a.page.getByTestId("remote-settings-message")).toHaveText("已保存远程创建项目设置");
  await screenshot(a.app, "studio", "remote-project-settings", a.page);
  await a.page.getByTestId("remote-settings-close").click();

  await b.page.getByRole("button", { name: "+ 新任务" }).click();
  await b.page.getByTestId("draft-side").getByRole("button", { name: "在别的设备上" }).click();
  const draft = b.page.getByTestId("remote-draft");
  const bar = draft.getByTestId("remote-project-bar");
  await expect(bar).toContainText("TeamProjects");
  await expect(bar).not.toContainText(parent);
  await expect(bar.getByTestId("remote-project-existing")).toHaveCount(0);
  await bar.getByTestId("remote-project-browse").click();
  const directory = b.page.getByTestId("directory-tree");
  await expect(directory).toContainText("项目说明.md");
  await expect(directory).not.toContainText("只保留在远端");
  await expect(directory).not.toContainText(parent);
  await directory.getByRole("button", { name: "场景 Demo", exact: true }).click();
  await expect(directory).toContainText("美术清单.txt");
  await screenshot(b.app, "studio", "remote-project-contents", b.page);
  await directory.getByRole("button", { name: "素材", exact: true }).click();
  await expect(directory).toContainText("此目录没有可显示的内容");
  writeFileSync(join(assets, "山林.png"), "");
  await directory.getByRole("button", { name: "刷新" }).click();
  await expect(directory).toContainText("山林.png");
  await expect(directory).toContainText("美术清单.txt");
  await expect(directory).toContainText("项目说明.md");
  await expect(bar.getByTestId("remote-destination")).toHaveText("TeamProjects / 场景 Demo / 素材");
  await directory.getByRole("button", { name: "折叠 素材" }).click();
  await expect(directory).not.toContainText("山林.png");
  await directory.getByRole("button", { name: "展开 素材" }).click();
  await bar.getByTestId("remote-project-new").click();
  await bar.getByLabel("新项目名").fill("UnityDemo");
  await screenshot(b.app, "studio", "remote-project-new", b.page);
  await bar.getByTestId("remote-project-submit").click();
  await expect(bar).toContainText("等待 A 台式机");
  await expect(b.page.getByTestId("remote-draft-start")).toBeDisabled();
  expect(existsSync(join(parent, "UnityDemo"))).toBe(false);
  await expect(remote.getByTestId("project-request")).toContainText(join(assets, "UnityDemo"));
  await screenshot(a.app, "studio", "remote-project-request", a.page);
  await remote.getByTestId("project-approve").click();
  await expect(draft.getByRole("group", { name: "项目" }).getByRole("button", { name: /UnityDemo/ })).toHaveAttribute("aria-pressed", "true");
  await expect(directory.getByRole("button", { name: "UnityDemo", exact: true })).toBeVisible();
  await expect(b.page.getByRole("group", { name: "远程项目 · A 台式机" })).toContainText("UnityDemo");
  await remote.getByTestId("remote-settings-open").click();
  await settings.getByTestId("project-browse").uncheck();
  await settings.getByTestId("project-root-save").click();
  await expect(directory).toHaveCount(0);
  await bar.getByTestId("remote-project-browse").click();
  await expect(bar).toContainText("勾选「允许查看目录」");
  await expect(bar).not.toContainText("项目说明.md");
  await a.page.getByTestId("remote-settings-close").click();
  await expect(b.page.getByTestId("remote-draft-start")).toBeEnabled();
  const project = (await a.api<{ workspaces: Workspace[] }>("GET", "/api/state")).workspaces.find((w) => w.name === "UnityDemo")!;
  expect(project.path).toBe(join(assets, "UnityDemo"));
  expect(existsSync(join(parent, "UnityDemo"))).toBe(false);
  expect((await a.api<RemoteState>("GET", "/api/remote")).allowedProjects.workspaceIds).toEqual([]);
  await b.page.getByTestId("remote-draft-text").fill("列出项目计划");
  await b.page.getByTestId("remote-draft-start").click();
  await expect(b.page.getByTestId("remote-draft-waiting")).toBeVisible();
  expect((await a.api<RemoteState>("GET", "/api/remote")).taskRequests[0]?.preset?.workspaceId).toBe(project.id);
});

test("remote project navigation and task directories stay scoped to projects created from this device", async () => {
  test.setTimeout(120_000);
  const { a, b } = await twoPaired();
  const root = realpathSync.native(a.workspace("Projects"));
  const toB = { account: "笔记本的我", device: (await b.api<RemoteState>("GET", "/api/remote")).device!.id };
  const toA = { account: "台式机的我", device: (await a.api<RemoteState>("GET", "/api/remote")).device!.id };
  const shared = await a.api<Workspace>("POST", "/api/workspaces", { path: a.workspace("共享项目") });
  await a.api("PUT", "/api/remote/allowed-projects", { workspaceIds: [shared.id], common: true });
  await a.api("PUT", "/api/remote/allowed", { profiles: ["codex-mock"], defaultProfile: null, permission: null });
  await a.api("PUT", "/api/remote/project-root", { root, folders: [], peers: [{ ...toB, browse: true, auto: true }] });
  const { projectRoot } = await b.api<{ projectRoot: { revision: string } }>("GET", "/api/remote/catalog?" + new URLSearchParams(toA));
  const project = await b.api<{ workspaceId: string }>("POST", "/api/remote/project", { ...toA, revision: projectRoot.revision, name: "远程设计", mode: "new" });
  const nav = b.page.getByRole("group", { name: "远程项目 · A 台式机" });
  await expect(nav).toContainText("远程设计");
  await expect(nav).not.toContainText("共享项目");
  const folder = a.workspace(join("Projects", "远程设计", "文档"));
  writeFileSync(join(folder, "界面.md"), "正文不可见");
  writeFileSync(join(root, "其他.txt"), "");
  for (const [title, workspaceId] of [["审阅界面", project.workspaceId], ["共享任务", shared.id]]) {
    const firstSession = workspaceId === project.workspaceId ? { profileId: "codex-mock", text: "帮我查看项目目录" } : undefined;
    const { task } = await a.api<{ task: Task }>("POST", "/api/tasks", { title, workspaceId, firstSession });
    await a.api("POST", "/api/remote/grants", { ...toB, taskId: task.id });
  }
  await b.page.locator(".view-tabs").getByRole("button", { name: "列表", exact: true }).click();
  await expect(b.page.getByTestId("list-row")).toHaveCount(2);
  await nav.getByRole("button", { name: /远程设计/ }).click();
  await expect(b.page.getByTestId("list-row")).toHaveCount(1);
  await expect(b.page.getByTestId("list-remote-project")).toHaveText("远程设计");
  await screenshot(b.app, "studio", "remote-project-list", b.page);
  await b.page.getByTestId("filter-save").click();
  await expect(b.page.getByTestId("filter-save-name")).toHaveValue("远程设计");
  await b.page.getByTestId("filter-save-ok").click();
  await expect(b.page.getByTestId("filter-saved")).toContainText("远程设计");
  await b.page.getByTestId("scope-all").click();
  await expect(b.page.getByTestId("list-row")).toHaveCount(2);
  await b.page.getByTestId("quick-tag").getByRole("button", { name: "远程设计", exact: true }).click();
  await expect(b.page.getByTestId("list-row")).toHaveCount(1);
  await b.page.getByRole("button", { name: "+ 新任务" }).click();
  await expect(b.page.getByTestId("remote-draft").getByRole("button", { name: "远程设计" })).toHaveAttribute("aria-pressed", "true");
  await b.page.getByTestId("back").click();
  await b.page.getByTestId("list-row").getByText("审阅界面", { exact: true }).click();
  await expect(b.page.getByTestId("msg-agent").last()).toContainText("MOCK", { timeout: 30_000 });
  const toggle = b.page.getByTestId("task-directory-toggle");
  await toggle.click();
  const tree = b.page.getByTestId("directory-tree");
  await tree.getByRole("button", { name: "文档", exact: true }).click();
  await expect(tree).toContainText("界面.md");
  await expect(tree).not.toContainText("正文不可见");
  await expect(tree).not.toContainText("其他.txt");
  await screenshot(b.app, "studio", "remote-task-tree", b.page);
  await toggle.click();
  await expect(tree).toHaveCount(0);
  await toggle.click();
  await expect(tree).toContainText("文档");
  await a.page.getByTestId("task-card").filter({ hasText: "审阅界面" }).click();
  await a.page.getByTestId("task-directory-toggle").click();
  await expect(a.page.getByTestId("directory-tree")).toContainText("文档");
  await screenshot(a.app, "studio", "local-task-tree", a.page);
  await a.api("PUT", "/api/remote/project-root", { root, folders: [], peers: [{ ...toB, auto: true }] });
  await expect(tree).toHaveCount(0);
  await expect(toggle).toBeDisabled();
  await b.page.getByTestId("scope-all").click();
  await b.page.getByTestId("list-row").getByText("共享任务", { exact: true }).click();
  await expect(toggle).toBeDisabled();
});

test("a newly created remote task still opens its directory with no project id on the copy, and hiding it only affects the host’s home views", async () => {
  test.setTimeout(120_000);
  const { a, b } = await twoPaired();
  const root = realpathSync.native(a.workspace("Projects"));
  const toB = { account: "笔记本的我", device: (await b.api<RemoteState>("GET", "/api/remote")).device!.id };
  const toA = { account: "台式机的我", device: (await a.api<RemoteState>("GET", "/api/remote")).device!.id };
  const local = await a.api<Workspace>("POST", "/api/workspaces", { path: a.workspace("本地开发") });
  await a.api("POST", "/api/tasks", { title: "本地任务", workspaceId: local.id });
  await a.api("PUT", "/api/remote/security", { sameAccount: "run", otherAccount: "run" });
  await a.api("PUT", "/api/remote/allowed", { profiles: ["codex-mock"], defaultProfile: null, permission: null });
  await a.api("PUT", "/api/remote/project-root", { root, folders: [], peers: [{ ...toB, browse: true, auto: true }] });
  const { projectRoot } = await b.api<{ projectRoot: { revision: string } }>("GET", "/api/remote/catalog?" + new URLSearchParams(toA));
  const project = await b.api<{ workspaceId: string }>("POST", "/api/remote/project", { ...toA, revision: projectRoot.revision, name: "subRemoteTest", mode: "new" });
  writeFileSync(join(root, "subRemoteTest", "目录验证.txt"), "");
  const entry = b.page.getByRole("group", { name: "远程项目 · A 台式机" }).getByRole("button", { name: /subRemoteTest/ });
  await entry.click();
  await b.page.getByRole("button", { name: "+ 新任务" }).click();
  await expect(b.page.getByTestId("remote-draft").getByRole("button", { name: "subRemoteTest" })).toHaveAttribute("aria-pressed", "true");
  await b.page.getByTestId("remote-draft-text").fill("列出目录里的文件");
  await b.page.getByTestId("remote-draft-start").click();
  await expect(b.page.getByTestId("msg-agent").last()).toContainText("MOCK", { timeout: 30_000 });
  const toggle = b.page.getByTestId("task-directory-toggle");
  await expect(toggle).toBeEnabled();
  await expect(entry.locator(".count")).toHaveText("1");

  // The saved task on the controlling computer can have the project name but no project id.
  let omitted = false;
  await b.page.routeWebSocket("**/api/events?*", (socket) => {
    const server = socket.connectToServer();
    server.onMessage((message) => {
      const event = JSON.parse(String(message));
      if (event.type === "task.upserted" && event.task.remote) delete event.task.remote.projectId;
      socket.send(JSON.stringify(event));
    });
  });
  await b.page.route("**/api/state", async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    for (const task of json.tasks as Task[]) {
      if (task.remote && task.remote.projectId === project.workspaceId) {
        delete task.remote.projectId;
        omitted = true;
      }
    }
    await route.fulfill({ response, json });
  });
  await b.page.reload();
  await expect(toggle).toBeVisible();
  expect(omitted).toBe(true);
  await expect(toggle).toBeEnabled();
  await expect(entry.locator(".count")).toHaveText("1");
  await toggle.click();
  await expect(b.page.getByTestId("directory-tree")).toContainText("目录验证.txt");
  await screenshot(b.app, "studio", "remote-directory-restored", b.page);

  // A freshly built window can still be served by the controller's older resident Host.
  const tree = b.page.getByTestId("directory-tree");
  const health = await b.api<{ pid: number; version: string }>("GET", "/api/health");
  await routeOnce(b.page, (url) => /^\/api\/tasks\/[^/]+\/directory$/.test(url.pathname), (route) =>
    route.fulfill({ status: 404, json: { error: { code: "not_found", message: `no route for POST ${new URL(route.request().url()).pathname}` } } }));
  await tree.getByRole("button", { name: "刷新" }).click();
  await expect(tree.getByRole("alert")).toContainText(health.version === "dev" ? `本机后台（进程 ${health.pid}）缺少目录接口` : "请更新本机的 Studio");
  await screenshot(b.app, "studio", "remote-directory-old-host", b.page);
  await tree.getByRole("button", { name: "重试" }).click();
  await expect(tree).toContainText("目录验证.txt");

  const incoming = a.page.getByTestId("scope-ws-subRemoteTest");
  const visibility = a.page.getByTestId("nav-other-projects");
  const all = a.page.getByTestId("scope-all");
  const cards = a.page.getByTestId("task-card");
  await expect(cards).toHaveCount(2);
  await incoming.click();
  await expect(cards).toHaveCount(1);
  await expect(cards).toContainText("列出目录里的文件");
  await screenshot(a.app, "studio", "other-projects-shown", a.page);
  await visibility.click();
  await expect(incoming).toHaveCount(0);
  await expect(all).toHaveAttribute("aria-current", "true");
  await expect(all.locator(".count")).toHaveText("1");
  await expect(cards).toHaveCount(1);
  await expect(cards).toContainText("本地任务");
  await a.page.locator(".view-tabs").getByRole("button", { name: "列表", exact: true }).click();
  const rows = a.page.getByTestId("list-row");
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText("本地任务");
  await a.page.evaluate(() => localStorage.setItem("amo.navWidth", "180"));
  await a.page.reload();
  await expect(visibility).toHaveAttribute("aria-pressed", "false");
  await expect(rows).toHaveCount(1);
  await expect(incoming).toHaveCount(0);
  await a.page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  await expect(visibility).toBeInViewport();
  await screenshot(a.app, "studio", "other-projects-hidden", a.page);
  writeFileSync(join(root, "subRemoteTest", "仍可访问.txt"), "");
  await b.page.getByTestId("directory-tree").getByRole("button", { name: "刷新" }).click();
  await expect(b.page.getByTestId("directory-tree")).toContainText("仍可访问.txt");
  await visibility.click();
  await expect(rows).toHaveCount(2);
  await expect(incoming).toBeVisible();
  await incoming.click();
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText("列出目录里的文件");
  await visibility.click();
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText("本地任务");
  await expect(a.page.getByTestId("filter-chip")).toHaveCount(0);

  // The same switch applies to the next project too. A's workspace and B's grant are still live.
  const next = await b.api<{ workspaceId: string }>("POST", "/api/remote/project", { ...toA, revision: projectRoot.revision, name: "secondProject", mode: "new" });
  await a.api("POST", "/api/tasks", { title: "另一个项目里的任务", workspaceId: next.workspaceId });
  await expect(visibility).toContainText("2");
  await expect(rows).toHaveCount(1);
  await expect(a.page.getByTestId("scope-ws-secondProject")).toHaveCount(0);
  await visibility.click();
  await expect(rows).toHaveCount(3);
  await expect(a.page.getByTestId("scope-ws-secondProject")).toBeVisible();
  await expect(incoming).toBeVisible();

  // A version that supports task-directory but predates grantedTaskIds still checks the actual task.
  await b.page.route("**/api/remote/catalog?*", async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    for (const p of json.projects) delete p.grantedTaskIds;
    await route.fulfill({ response, json });
  });
  await b.page.reload();
  await expect(toggle).toBeEnabled();
  await expect(b.page.getByTestId("directory-tree")).toContainText("仍可访问.txt");
  await a.api("PUT", "/api/remote/project-root", { root, folders: [], peers: [{ ...toB, auto: true }] });
  await expect(toggle).toBeDisabled();
  await expect(b.page.getByTestId("directory-tree")).toHaveCount(0);
});

test("A ticks a project and a model; B creates a task on A from its new-task page: made in the topic and project, running on A, the copy opened on B", async () => {
  test.setTimeout(300_000);
  const { a, b } = await twoPaired();

  // A: two projects and a topic whose projects are both (only one will be allowed).
  const allowed = await a.api<Workspace>("POST", "/api/workspaces", { path: a.workspace("可以远程的项目") });
  const other = await a.api<Workspace>("POST", "/api/workspaces", { path: a.workspace("不给远程的项目") });
  const topic = await a.api<Topic>("POST", "/api/topics", { title: "掉落表整理", workspaceIds: [allowed.id, other.id] });

  // B before A ticked anything: the switch is there, and the page says where to tick on A.
  await b.page.getByRole("button", { name: "+ 新任务" }).click();
  const side = b.page.getByTestId("draft-side");
  await expect(side).toBeVisible();
  await side.getByRole("button", { name: "在别的设备上" }).click();
  const draft = b.page.getByTestId("remote-draft");
  await expect(draft.getByTestId("remote-draft-device")).toHaveText("A 台式机");
  await expect(draft.getByTestId("remote-draft-device")).toHaveAttribute("aria-pressed", "true");
  await expect(draft.getByTestId("remote-draft-state")).toContainText("A 台式机 还没勾远端允许的项目：在那台电脑的 远程 → 远程设置 里勾");
  await expect(b.page.getByTestId("remote-draft-start")).toBeDisabled();
  await screenshot(b.app, "studio", "remote-create-not-allowed", b.page);
  // A: 远程 → 远程设置: a model, then a project (not the common folder).
  const aRemote = await openRemote(a.page);
  await aRemote.getByTestId("remote-settings-open").click();
  const aSettings = a.page.getByRole("dialog", { name: "远程设置", exact: true });
  const mock = (await a.api<{ profiles: ModelProfile[] }>("GET", "/api/state")).profiles.find((p) => p.id === "codex-mock")!;
  const models = aSettings.getByTestId("remote-allowed");
  await models.getByTestId("remote-allowed-item").filter({ hasText: mock.label }).locator("input").check();
  await models.getByTestId("remote-allowed-save").click();
  await expect(aSettings.getByTestId("remote-settings-message")).toHaveText("已保存远端允许的模型");
  const projects = aSettings.getByTestId("remote-allowed-projects");
  await expect(projects.getByTestId("remote-allowed-projects-state")).toHaveText("! 一个都不勾：别的设备不能在这台电脑上建任务。");
  await projects.getByTestId("remote-allowed-project").filter({ hasText: "可以远程的项目" }).locator("input").check();
  await expect(projects.getByTestId("remote-allowed-projects-state")).toHaveText("别的设备可以在 1 个项目里建任务。");
  await projects.getByTestId("remote-allowed-projects-save").click();
  await expect(aSettings.getByTestId("remote-settings-message")).toHaveText("已保存远端允许的项目");
  await projects.scrollIntoViewIfNeeded();
  await screenshot(a.app, "studio", "remote-allowed-projects", a.page);
  expect((await a.api<RemoteState>("GET", "/api/remote")).allowedProjects).toEqual({ workspaceIds: [allowed.id], common: false });
  // 安全 (2026-10-29): B is another account here, whose tasks wait for a yes by default; A lets them start at once
  // (remote-create-confirm below keeps the default).
  const security = aSettings.getByTestId("remote-security");
  await expect(security.getByTestId("remote-security-sameAccount")).toHaveValue("run");
  await expect(security.getByTestId("remote-security-otherAccount")).toHaveValue("confirm");
  await security.getByTestId("remote-security-otherAccount").selectOption("run");
  await expect(security.getByTestId("remote-security-warning")).toContainText("个人订阅不能给别人用");
  await security.getByTestId("remote-security-save").click();
  await expect(aSettings.getByTestId("remote-settings-message")).toHaveText("已保存安全设置");
  await security.scrollIntoViewIfNeeded();
  await screenshot(a.app, "studio", "remote-security", a.page);
  expect((await a.api<RemoteState>("GET", "/api/remote")).security).toEqual({ sameAccount: "run", otherAccount: "run" });

  // 2026-10-30 (the user: B kept the old catalog after A saved): B's page, open all along, has A's choices now.
  await expect(draft.getByTestId("remote-draft-state")).toHaveCount(0);
  await expect(draft.getByRole("group", { name: "项目" }).getByRole("button")).toHaveText(["不选", "可以远程的项目"]);
  await expect(b.page.getByTestId("remote-draft-model")).toHaveText([`Codex · ${mock.label}`]);
  await expect(b.page.getByTestId("remote-draft-start")).toBeEnabled();

  // Back to this computer: the local rows again.
  await side.getByRole("button", { name: "在这台电脑上" }).click();
  await expect(b.page.getByRole("group", { name: "设备" })).toHaveCount(0);
  await expect(b.page.getByRole("group", { name: "项目" })).toBeVisible();
  await b.page.getByTestId("back").click();


  // B: 远程 → A's card → 在它上面新建任务: the new-task page in 「在别的设备上」, A picked, A's catalog.
  const bRemote = await openRemote(b.page);
  await bRemote.getByTestId("remote-peer").filter({ hasText: "A 台式机" }).getByTestId("remote-new-task").click();
  await expect(b.page.getByTestId("draft-side-remote")).toHaveAttribute("aria-pressed", "true");
  const topics = draft.getByRole("group", { name: "专题" });
  const projectRow = draft.getByRole("group", { name: "项目" });
  await expect(topics.getByRole("button", { name: "掉落表整理" })).toBeVisible();
  // Only the allowed project; 「不选」 (the common folder) is not allowed there.
  await expect(projectRow.getByRole("button")).toHaveText(["不选", "可以远程的项目"]);
  await expect(projectRow.getByRole("button", { name: "不选" })).toBeDisabled();
  await expect(b.page.getByTestId("remote-draft-model")).toHaveText([`Codex · ${mock.label}`]);
  await expect(b.page.getByTestId("remote-draft-model")).toHaveAttribute("aria-pressed", "true");
  await expect(b.page.getByTestId("remote-draft-attach-note")).toContainText("图片和文件开始时一起传到那台电脑");
  // The topic picks its one allowed project.
  await topics.getByRole("button", { name: "掉落表整理" }).click();
  await expect(projectRow.getByRole("button", { name: /可以远程的项目/ })).toHaveAttribute("aria-pressed", "true");
  await expect(b.page.getByTestId("scope-hint")).toHaveText("在 A 台式机 上的 可以远程的项目 里运行 · 放进那边的「掉落表整理」");
  const text = b.page.getByTestId("remote-draft-text");
  // 问题 #1 (2026-10-31, the user: 只列被控端的): @ offers only 提示词模板…, listing A's global templates and the picked
  // project's — not A's other project's, not B's own; read-only, one pastes into the first sentence.
  await a.api("POST", "/api/prompt-templates", { title: "A 全局的巡检", body: "在 A 上看一遍" });
  await a.api("POST", "/api/prompt-templates", { title: "A 这个项目的", body: "p", workspaceId: allowed.id });
  await a.api("POST", "/api/prompt-templates", { title: "A 别的项目的", body: "o", workspaceId: other.id });
  await b.api("POST", "/api/prompt-templates", { title: "B 自己的", body: "b" });
  await text.fill("@");
  const suggest = b.page.getByTestId("suggest");
  await expect(suggest.getByRole("option")).toHaveText([/提示词模板/]);
  await suggest.getByRole("option", { name: /提示词模板/ }).click();
  const templates = b.page.getByTestId("prompt-dialog");
  await expect(templates.getByTestId("prompt-item")).toHaveCount(2);
  await expect(templates.getByTestId("prompt-item").filter({ hasText: "A 这个项目的" })).toContainText("在 A 台式机 上 · 可以远程的项目");
  await templates.getByTestId("prompt-item").filter({ hasText: "A 全局的巡检" }).click();
  await expect(templates.getByTestId("prompt-preview")).toContainText("在 A 台式机 上 · 全局");
  await expect(templates.getByTestId("prompt-preview")).toContainText("要改去那台电脑上改");
  await expect(templates.getByTestId("prompt-new")).toHaveCount(0);
  await screenshot(b.app, "studio", "remote-create-templates", b.page);
  await templates.getByTestId("prompt-ok").click();
  await expect(text).toHaveValue("在 A 上看一遍");
  await text.fill("在台式机上整理掉落表");
  await screenshot(b.app, "studio", "remote-create-page", b.page);
  await text.press("Enter");

  // B: the copy's task page, the session running on A.
  await expect(b.page.locator(".page-head")).toContainText("在台式机上整理掉落表", { timeout: 60_000 });
  await expect(b.page.getByTestId("msg-agent").last()).toContainText("MOCK: 在台式机上整理掉落表", { timeout: 60_000 });
  await screenshot(b.app, "studio", "remote-create-running", b.page);
  // A: the task in the topic and the allowed project, granted to B, its session on the allowed model.
  const aState = await a.api<{ tasks: Task[]; sessions: Session[] }>("GET", "/api/state");
  const made = aState.tasks.find((t) => t.title === "在台式机上整理掉落表")!;
  expect(made).toMatchObject({ workspaceId: allowed.id, topicId: topic.id, column: "doing" });
  expect(aState.sessions.filter((s) => s.taskId === made.id).map((s) => s.profileId)).toEqual(["codex-mock"]);
  expect((await a.api<RemoteState>("GET", "/api/remote")).grants).toMatchObject([{ taskId: made.id, account: "笔记本的我" }]);
  // Existing remote tasks use the same owner-side picker when starting another session.
  await b.page.getByTestId("new-session-toggle").click();
  const dialog = b.page.getByTestId("new-session-dialog");
  await dialog.getByTestId("remote-model-id").selectOption("mock-model", { timeout: 30_000 });
  await dialog.getByTestId("remote-model-effort").selectOption("low");
  await dialog.getByTestId("remote-start").click();
  await expect(dialog).toHaveCount(0);
  const started = await until(
    () => a.api<{ sessions: Session[] }>("GET", "/api/state"),
    (s) => s.sessions.filter((item) => item.taskId === made.id).length === 2,
    "new session on A",
  );
  expect(started.sessions.some((s) => s.taskId === made.id && s.options?.model === "mock-model" && s.options.effort === "low")).toBe(true);

  // B's board: the remote card (the task page returns to the board: 远程 is a dialog).
  await b.page.getByTestId("back").click();
  const card = b.page.getByTestId("task-card").filter({ hasText: "在台式机上整理掉落表" });
  await expect(card).toHaveAttribute("data-remote", "online", { timeout: 30_000 });
});

test("安全: B is another account, so its task waits on A — B is told before and after sending, A sees what B picked, allows it and it runs", async () => {
  test.setTimeout(300_000);
  const { a, b } = await twoPaired();
  const allowed = await a.api<Workspace>("POST", "/api/workspaces", { path: a.workspace("可以远程的项目") });
  await a.api("PUT", "/api/remote/allowed-projects", { workspaceIds: [allowed.id], common: false });
  await a.api("PUT", "/api/remote/allowed", { profiles: ["codex-mock"], defaultProfile: null, permission: null });
  expect((await a.api<RemoteState>("GET", "/api/remote")).security).toEqual({ sameAccount: "run", otherAccount: "confirm" });

  // B: the page says it waits for A before anything is sent, and the button says so.
  await b.page.getByRole("button", { name: "+ 新任务" }).click();
  await b.page.getByTestId("draft-side").getByRole("button", { name: "在别的设备上" }).click();
  await expect(b.page.getByTestId("remote-draft-how")).toContainText("要 A 台式机 那边同意后才建任务、开跑");
  await expect(b.page.getByTestId("remote-draft-start")).toContainText("发给那边确认");
  await b.page.getByTestId("remote-draft").getByRole("group", { name: "项目" }).getByRole("button", { name: /可以远程的项目/ }).click();
  // The mock CLI on A supplies its exact model and supported efforts. The request must retain both.
  await b.page.getByTestId("remote-model-id").selectOption("mock-model", { timeout: 30_000 });
  await b.page.getByTestId("remote-model-effort").selectOption("low");
  // A file goes along (2026-10-29 evening): picked here, sent before the task.
  const notes = join(b.workspace("B 的文件"), "掉落说明.txt");
  writeFileSync(notes, "Boss 掉率 5%");
  await b.page.getByTestId("remote-draft-attach-input").setInputFiles(notes);
  await expect(b.page.locator(".attach-tray")).toContainText("掉落说明.txt");
  const text = b.page.getByTestId("remote-draft-text");
  await text.fill("等台式机点头再跑");
  await text.press("Enter");
  await expect(b.page.getByTestId("remote-draft-waiting")).toContainText("已发给 A 台式机：要那边同意后才建任务、开跑");
  await screenshot(b.app, "studio", "remote-create-waiting", b.page);
  expect((await a.api<{ tasks: Task[] }>("GET", "/api/state")).tasks.some((t) => t.title === "等台式机点头再跑")).toBe(false);
  // B's 远程 shows it waiting.
  const bRemote = await openRemote(b.page);
  await expect(bRemote.getByTestId("remote-ask")).toContainText("等 A 台式机 同意");

  // A: 远程 shows what B picked; 同意… starts from it.
  const aRemote = await openRemote(a.page);
  const card = aRemote.getByTestId("remote-task-request");
  await expect(card).toContainText("想在这台电脑上建任务：「等台式机点头再跑」");
  await expect(card.getByTestId("remote-task-request-preset")).toContainText("那边选的：项目 可以远程的项目");
  await expect(card.getByTestId("remote-task-request-attached")).toContainText("带了 1 个文件：掉落说明.txt");
  await card.getByTestId("remote-task-accept").click();
  const accept = a.page.getByTestId("remote-accept-dialog");
  await expect(accept.getByTestId("remote-accept-workspace")).toHaveValue(allowed.id);
  await expect(accept.getByTestId("remote-accept-model")).toHaveValue("codex-mock");
  await expect(card.getByTestId("remote-task-request-preset")).toContainText("mock-model");
  await expect(accept.getByTestId("remote-accept-model-id")).toHaveValue("requested");
  await screenshot(a.app, "studio", "remote-create-confirm", a.page);
  await accept.getByTestId("remote-accept-confirm").click();
  await expect(aRemote.getByTestId("remote-task-request")).toHaveCount(0);

  // Made on A where B picked, and B's board gets the card.
  const made = await until(() => a.api<{ tasks: Task[] }>("GET", "/api/state"), (s) => s.tasks.some((t) => t.title === "等台式机点头再跑"), "made on A");
  expect(made.tasks.find((t) => t.title === "等台式机点头再跑")).toMatchObject({ workspaceId: allowed.id, column: "doing" });
  // Its first message names the file at A's path, with B's content.
  const madeTask = made.tasks.find((t) => t.title === "等台式机点头再跑")!;
  const first = await until(
    async () => {
      const st = await a.api<{ sessions: Session[] }>("GET", "/api/state");
      const s = st.sessions.find((x) => x.taskId === madeTask.id);
      return s ? (await a.api<SessionItem[]>("GET", `/api/sessions/${s.id}/items`)).find((i) => i.type === "user") : undefined;
    },
    Boolean,
    "the first message on A",
  );
  const running = (await a.api<{ sessions: Session[] }>("GET", "/api/state")).sessions.find((s) => s.taskId === madeTask.id);
  expect(running?.options).toMatchObject({ model: "mock-model", effort: "low" });
  const ref = /- (.+掉落说明\.txt)/.exec((first as { text: string }).text)?.[1];
  expect(ref && readFileSync(ref, "utf8")).toBe("Boss 掉率 5%");
  await expect(bRemote.getByTestId("remote-ask")).toContainText("A 台式机 同意了「等台式机点头再跑」", { timeout: 30_000 });
  await bRemote.getByTestId("remote-dialog-close").click();
  await b.page.getByTestId("back").click();
  await expect(b.page.getByTestId("task-card").filter({ hasText: "等台式机点头再跑" })).toHaveAttribute("data-remote", "online", { timeout: 30_000 });
});
