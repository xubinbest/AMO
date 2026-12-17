import { join } from "node:path";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test } from "@playwright/test";
import type { ModelChannel, ProfileChoices, StateSnapshot, StudioSettings, SwitchCandidate } from "@amo-studio/protocol";
import { listenInStudioRange, MOCK_MODEL_CATALOG, startMockAnthropic } from "@amo-studio/testkit";
import { launchStudio, screenshot } from "../support/studio.js";

/** Reproduce the relay's none-only catalog without relying on whatever models the installed CLI bundles. */
function relayStudio() {
  const root = mkdtempSync(join(tmpdir(), "amo-mac-relay-"));
  const catalog = join(root, "relay.json");
  const mock = JSON.parse(readFileSync(MOCK_MODEL_CATALOG, "utf8")).models[0];
  const gpt = { ...mock, slug: "gpt-6.3-astra", display_name: "gpt-6.3-astra", description: "Relay model", supported_reasoning_levels: [{ effort: "none", description: "None" }], default_reasoning_level: "none", service_tiers: [], additional_speed_tiers: [] };
  writeFileSync(catalog, JSON.stringify({ models: [gpt, mock] }));
  const codex = join(root, "test-codex");
  writeFileSync(codex, `#!/bin/sh\nexec codex -c 'model_catalog_json=${JSON.stringify(catalog)}' "$@"\n`, { mode: 0o700 });
  return launchStudio({ root, env: { AMO_STUDIO_CODEX: codex } });
}

test("Windows model settings: independent logins are opt-in and CC Switch works without changing them", async ({}, info) => {
  const studio = await launchStudio({ env: { CLAUDE_CONFIG_DIR: join(info.outputDir, "my-claude") } });
  try {
    const { app, page } = studio;
    if (process.platform !== "win32") {
      await page.addInitScript(() => Object.defineProperty(navigator, "platform", { value: "Win32" }));
      // Simulate the Windows Host's pending preference, keeping the test Host on its mock login.
      await page.route("**/api/settings", async (route) => {
        const response = await route.fetch();
        await route.fulfill({ response, json: { ...await response.json(), nextIsolatedModelAccounts: true } });
      });
      await page.reload();
    }
    await page.getByRole("button", { name: "设置" }).click();
    const dialog = page.getByRole("dialog", { name: "设置" });
    await dialog.getByRole("tab", { name: "模型" }).click();
    await dialog.locator('[data-testid="channel-nav"][data-id="claude-subscription"]').click();
    const isolation = dialog.getByTestId("isolate-model-accounts");
    if (process.platform === "win32") {
      await expect(isolation).not.toBeChecked();
      await isolation.check();
    }
    await expect(isolation).toBeChecked();
    await expect(dialog).toContainText("完全退出 Studio");
    await screenshot(app, "studio", "windows-channel-logins", page);
    await dialog.getByTestId("switch-open").click();
    const modal = page.getByTestId("switch-import");
    await expect(modal).toContainText("Windows 凭据管理器");
    await expect(modal).toContainText("未找到本机 CC Switch 数据库");
    const db = new DatabaseSync(join(studio.dataDir, "test-cc-switch.db"));
    try {
      db.exec("CREATE TABLE providers(id TEXT, app_type TEXT, name TEXT, is_current INTEGER, category TEXT, settings_config TEXT)");
      db.prepare("INSERT INTO providers VALUES ('c', 'claude', '测试渠道', 1, 'custom', ?)").run(JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://relay.example", ANTHROPIC_API_KEY: "mock-only-key", ANTHROPIC_MODEL: "mock-sonnet" } }));
    } finally {
      db.close();
    }
    await modal.getByRole("button", { name: "刷新预览" }).click();
    await modal.getByRole("checkbox", { name: "测试渠道" }).check();
    await expect(modal).not.toContainText("mock-only-key");
    await screenshot(app, "studio", "windows-channel-import", page);
    await modal.getByTestId("switch-confirm").click();
    await expect(dialog.getByTestId("credential-message")).toContainText("Windows 凭据管理器");
    await expect(dialog.getByTestId("channel-title")).toHaveText("测试渠道");
    expect((await studio.api<StudioSettings>("GET", "/api/settings")).isolatedModelAccounts).toBeFalsy();
  } finally { await studio.close(); }
});

test("preview, select and import multiple CC Switch plans once, without displaying a key", async () => {
  const studio = process.platform === "darwin" ? await relayStudio() : await launchStudio();
  try {
    const { page, app } = studio;
    const db = new DatabaseSync(join(studio.dataDir, "test-cc-switch.db"));
    try {
      db.exec("CREATE TABLE providers(id TEXT, app_type TEXT, name TEXT, is_current INTEGER, category TEXT, settings_config TEXT, PRIMARY KEY (app_type,id))");
      const put = db.prepare("INSERT INTO providers VALUES (?, ?, ?, ?, ?, ?)");
      const config = 'model_provider = "custom"\nmodel = "mock-model"\n[model_providers.custom]\nbase_url = "https://relay.example/v1"\nwire_api = "responses"';
      put.run("one", "codex", "开发 API", 1, "custom", JSON.stringify({ config, auth: { OPENAI_API_KEY: "mock-only-one" } }));
      put.run("two", "codex", "开发 API fast", 0, "custom", JSON.stringify({ config, auth: { OPENAI_API_KEY: "mock-only-two" } }));
      put.run("three", "claude", "Claude Max API", 1, "custom", JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://relay.example", ANTHROPIC_AUTH_TOKEN: "mock-only-three" } }));
      put.run("four", "claude", "官方登录", 0, "official", "{}");
      put.run("five", "gemini", "不适用的 API", 0, "custom", "{}");
    } finally {
      db.close();
    }
    await page.getByRole("button", { name: "设置" }).click();
    const dialog = page.getByRole("dialog", { name: "设置" });
    await dialog.getByRole("tab", { name: "模型" }).click();
    await expect(dialog.getByTestId("channel-add-dsh")).toBeVisible();
    await dialog.getByTestId("channel-add-claude").click();
    await expect(page.getByTestId("channel-dialog")).toBeVisible();
    await expect(page.getByTestId("channel-kind-dsh")).toBeVisible();
    await page.keyboard.press("Escape");
    await dialog.getByTestId("switch-open").click();
    const modal = page.getByTestId("switch-import");
    const confirm = modal.getByTestId("switch-confirm");
    await expect(confirm).toHaveText("导入 0 个渠道");
    await expect(modal.getByRole("checkbox")).toHaveCount(3);
    await expect(modal).toContainText(process.platform === "darwin" ? "macOS 钥匙串" : "Windows 凭据管理器");
    await expect(modal).not.toContainText(/mock-only-|不适用的 API/);
    const candidates = await studio.api<SwitchCandidate[]>("GET", "/api/channels/cc-switch");
    expect(JSON.stringify(candidates)).not.toContain("mock-only-");
    const asked: unknown[] = [];
    await page.route("**/api/channels/cc-switch/models", async (route) => {
      asked.push(route.request().postDataJSON());
      await route.fulfill({ json: { models: ["mock-model", "gpt-6.3-astra", "other"] } });
    });
    const plan = (name: string) => modal.getByRole("checkbox", { name, exact: true });
    await plan("开发 API").check();
    await expect(confirm).toHaveText("导入 1 个渠道");
    expect(asked).toEqual([]);
    await modal.getByRole("button", { name: "取消" }).click();
    expect(await studio.api("GET", "/api/channels")).toEqual([]);
    await dialog.getByTestId("switch-open").click();
    await plan("开发 API").check();
    await modal.getByTestId("picker-refresh").click();
    await expect(plan("mock-model")).toBeChecked();
    await expect(plan("gpt-6.3-astra")).not.toBeChecked();
    await plan("gpt-6.3-astra").check();
    await plan("mock-model").uncheck();
    expect(asked).toEqual([{ id: candidates[0]!.id }]);
    await screenshot(app, "studio", "switch-preview", page);
    await plan("开发 API fast").check();
    await plan("Claude Max API").check();
    await expect(confirm).toHaveText("导入 3 个渠道");
    await expect(confirm).toBeDisabled();
    const claude = modal.getByTestId("switch-entry").filter({ hasText: "Claude Max API" });
    await claude.getByLabel("搜索或输入型号").fill("claude-custom");
    await claude.getByRole("button", { name: "添加型号" }).click();
    await confirm.click();
    await expect(modal).toHaveCount(0);
    await expect(dialog.getByTestId("credential-message")).toContainText("已导入 3 个渠道");
    await expect(dialog.getByTestId("channel-title")).toHaveText("开发 API");
    await expect(dialog.getByTestId("channel-page")).toContainText("Key 已保存");
    const channels = await studio.api<ModelChannel[]>("GET", "/api/channels");
    expect(channels.map((c) => c.label)).toEqual(["开发 API", "开发 API fast", "Claude Max API"]);
    expect(channels.map((c) => c.models)).toEqual([["gpt-6.3-astra"], ["mock-model"], ["claude-custom"]]);
    expect((await studio.api<ProfileChoices>("GET", `/api/profiles/${channels[2]!.id}/choices`)).models.map((m) => m.id)).toEqual(["claude-custom"]);
    await expect(dialog.getByTestId("model-order-row")).toHaveCount(1);
    await expect(dialog.getByTestId("model-order-row")).toContainText("gpt-6.3-astra");
    expect(JSON.stringify(channels)).not.toContain("mock-only-");
    const state = await studio.api<StateSnapshot>("GET", "/api/state");
    expect(state.profiles.filter((p) => p.custom).map((p) => p.id)).toEqual(channels.map((c) => c.id));
    await screenshot(app, "studio", "switch-channels", page);
    await dialog.getByTestId("switch-open").click();
    await expect(modal.getByText("已导入", { exact: true })).toHaveCount(3);
    await expect(confirm).toBeDisabled();
  } finally {
    await studio.close();
  }
});

test("Mac: refresh an existing channel, save only selected models, and send the chosen effort through Codex", async () => {
  test.skip(process.platform !== "darwin", "Mac 独立渠道");
  const studio = await relayStudio();
  const { page, mock, app } = studio;
  const model = "gpt-6.3-astra";
  let names = [model, "relay-2", "relay-3"];
  let fail = false;
  const server = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/v1/models") {
      const ok = req.headers.authorization === "Bearer mock-local" && !fail;
      res.writeHead(ok ? 200 : 403, { "content-type": "application/json" }).end(JSON.stringify(ok ? { data: names.map((id) => ({ id })) } : { error: "mock-local" }));
    } else if (req.method === "POST" && req.url === "/v1/responses") {
      const post = request(`${mock!.baseUrl}/responses`, { method: "POST" }, (reply) => { res.writeHead(reply.statusCode!, reply.headers); reply.pipe(res); });
      post.on("error", () => res.writeHead(502).end());
      req.pipe(post);
    } else res.writeHead(404).end();
  });
  try {
    await listenInStudioRange(server);
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    // The previous build saved one model and no allowlist. The original CC Switch DB isn't needed.
    const c = await studio.api<ModelChannel>("POST", "/api/channels", { kind: "codex", label: "开发 API", baseUrl, key: "mock-local", model });
    await expect(studio.api("POST", "/api/channels/models-test", { id: c.id, baseUrl: mock!.baseUrl })).rejects.toThrow(/网址已更改/);
    await page.getByRole("button", { name: "设置" }).click();
    const dialog = page.getByRole("dialog", { name: "设置" });
    await dialog.getByRole("tab", { name: "模型" }).click();
    await dialog.getByTestId("channel-nav").filter({ hasText: "开发 API" }).click();
    await expect(dialog.getByTestId("model-order")).toContainText(model, { timeout: 20_000 });
    await dialog.getByTestId("channel-edit").click();
    await page.getByTestId("channel-dialog").getByTestId("channel-save").click();
    await expect(page.getByTestId("channel-dialog")).toHaveCount(0);
    expect((await studio.api<ModelChannel[]>("GET", "/api/channels"))[0]!.models).toBeUndefined();
    await dialog.getByTestId("fetch-models").click();
    const form = page.getByTestId("channel-model-dialog");
    const box = (name: string) => form.getByRole("checkbox", { name, exact: true });
    await expect(box(model)).toBeChecked();
    await box("relay-2").check();
    await expect(box("relay-3")).not.toBeChecked();
    names = [model, "relay-2", "relay-4"];
    await form.getByTestId("picker-refresh").click();
    await expect(box("relay-4")).not.toBeChecked();
    await expect(box("relay-3")).toHaveCount(0);
    await expect(box("relay-2")).toBeChecked();
    await screenshot(app, "studio", "mac-channel-models", page);
    fail = true;
    await form.getByTestId("picker-refresh").click();
    await expect(form.getByRole("alert")).toContainText("403");
    await expect(form).not.toContainText("mock-local");
    await expect(box("relay-2")).toBeChecked();
    await form.getByTestId("save-models").click();
    await expect(form).toHaveCount(0);
    await expect(dialog.getByTestId("model-order-row")).toHaveCount(2);
    await expect(dialog.getByTestId("model-order")).toContainText("relay-2");
    await dialog.getByTestId("manage-models").click();
    await box("relay-2").uncheck();
    await box(model).uncheck();
    await expect(form.getByTestId("save-models")).toBeDisabled();
    await box(model).check();
    await form.getByTestId("save-models").click();
    await expect(dialog.getByTestId("model-order-row")).toHaveCount(1);
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "+ 新任务" }).click();
    await page.getByTestId("all-models").click();
    const row = page.getByTestId("model-drawer").getByRole("group", { name: "开发 API" });
    await expect(row.getByRole("button")).toHaveText([model]);
    await row.getByRole("button").click();
    await page.getByTestId("effort").getByRole("button", { name: "最高", exact: true }).click();
    await expect(page.getByTestId("effort-label")).toHaveText("最高");
    await page.getByTestId("effort").getByRole("button", { name: "超高" }).click();
    await expect(page.getByTestId("effort-label")).toHaveText("超高");
    await page.getByLabel("第一句话").fill("test relay effort");
    const start = page.getByRole("button", { name: /^开始/ });
    await start.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await screenshot(app, "studio", "mac-channel-effort", page);
    await start.click();
    await expect(page.getByTestId("msg-agent").last()).toContainText("MOCK: test relay effort", { timeout: 30_000 });
    expect(mock!.requests.at(-1)?.body).toMatchObject({ model, reasoning: { effort: "xhigh" } });
  } finally {
    await studio.close();
    server.closeAllConnections();
    server.close();
  }
});

test("Mac: select Claude models when adding a channel, then refresh using its saved x-api-key", async () => {
  test.skip(process.platform !== "darwin", "Mac 独立渠道");
  const studio = await relayStudio();
  const names = ["claude-mock-opus", "claude-mock-sonnet"];
  const server = createServer((req, res) => {
    const ok = req.method === "GET" && req.url === "/relay/v1/models" && !req.headers.authorization && req.headers["x-api-key"] === "mock-only-claude" && !!req.headers["anthropic-version"];
    res.writeHead(ok ? 200 : 403, { "content-type": "application/json" }).end(JSON.stringify({ data: ok ? names.map((id) => ({ id })) : [] }));
  });
  try {
    await listenInStudioRange(server);
    const { page } = studio;
    await page.getByRole("button", { name: "设置" }).click();
    const dialog = page.getByRole("dialog", { name: "设置" });
    await dialog.getByRole("tab", { name: "模型" }).click();
    await dialog.getByTestId("channel-add-claude").click();
    const add = page.getByTestId("channel-dialog");
    await add.getByTestId("channel-label").fill("测试 Claude API");
    await add.getByTestId("channel-url").fill(`http://127.0.0.1:${(server.address() as AddressInfo).port}/relay`);
    await add.getByTestId("channel-key").fill("mock-only-claude");
    await add.getByRole("button", { name: /x-api-key/ }).click();
    await add.getByRole("button", { name: "从上游获取模型" }).click();
    await expect(add.getByRole("checkbox", { name: names[0]! })).not.toBeChecked();
    await expect(add.getByTestId("channel-save")).toBeDisabled();
    await add.getByRole("checkbox", { name: names[1]! }).check();
    await add.getByTestId("channel-save").click();
    await expect(dialog.getByTestId("channel-title")).toHaveText("测试 Claude API");
    const rows = dialog.getByTestId("model-order-row");
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText(names[1]!);
    names.push("claude-mock-small");
    const form = page.getByTestId("channel-model-dialog");
    const box = (i: number) => form.getByRole("checkbox", { name: names[i]! });
    await dialog.getByTestId("fetch-models").click();
    await expect(box(1)).toBeChecked();
    await box(2).check();
    await form.getByRole("button", { name: "取消" }).click();
    await expect(rows).toHaveCount(1);
    await dialog.getByTestId("fetch-models").click();
    await expect(box(2)).not.toBeChecked();
    await box(1).uncheck();
    await box(2).check();
    await box(0).check();
    await form.getByTestId("save-models").click();
    await expect(rows).toHaveCount(2);
    await expect(rows.first()).toContainText(names[2]!);
    await expect(rows.last()).toContainText(names[0]!);
    const [channel] = await studio.api<ModelChannel[]>("GET", "/api/channels");
    expect(channel).toMatchObject({ model: names[2], models: [names[2], names[0]], keySaved: true, claudeAuth: "x-api-key" });
  } finally {
    await studio.close();
    server.closeAllConnections();
    server.close();
  }
});

function isolatedStudio(dsh = "") {
  const root = mkdtempSync(join(tmpdir(), "amo-mac-official-"));
  const terminal = join(root, "terminal");
  mkdirSync(terminal);
  writeFileSync(join(terminal, "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://terminal.example", ANTHROPIC_AUTH_TOKEN: "ignored" } }));
  writeFileSync(join(terminal, "config.toml"), 'model_provider = "wrong"\n[model_providers.wrong]\nbase_url = "https://terminal.example"');
  const claude = join(root, "fake-claude");
  const codex = join(root, "test-codex");
  // No real account in this test. Only the CLI's local model list and signed-out status are requested.
  writeFileSync(claude, `#!/bin/sh\ncase "$*" in\n  --version) echo '2.1.304 (Claude Code)' ;;\n  'auth status --json') echo '{"loggedIn":false}'; exit 1 ;;\n  *) exit 1 ;;\nesac\n`, { mode: 0o700 });
  writeFileSync(codex, `#!/bin/sh\ncase "$CODEX_HOME" in */data/codex/isolated/homes/codex-default) ;; *) exit 1 ;; esac\nexec codex -c features.plugins=false -c 'model_catalog_json=${JSON.stringify(MOCK_MODEL_CATALOG)}' -c 'cli_auth_credentials_store="file"' "$@"\n`, { mode: 0o700 });
  return launchStudio({ root, mockModel: false, env: {
    HOME: root, DSH_HOME: join(root, "empty-dsh-home"), AMO_STUDIO_DSH_DESKTOP: dsh,
    AMO_STUDIO_CLAUDE: claude, AMO_STUDIO_CODEX: codex, AMO_STUDIO_AGY: join(root, "not-installed"),
    CLAUDE_CONFIG_DIR: terminal, CODEX_HOME: terminal, OPENAI_API_KEY: "ignored", ANTHROPIC_AUTH_TOKEN: "ignored",
  } });
}

test("Mac: built-in official logins ignore terminal routes and check status without authenticating or sending a turn", async () => {
  test.skip(process.platform !== "darwin", "Mac 独立渠道");
  const studio = await isolatedStudio();
  try {
    const { page, app } = studio;
    const settings = await studio.api<StudioSettings>("GET", "/api/settings");
    expect(settings.isolatedModelAccounts).toBe(true);
    expect(settings.claudeLocal.dir).toBe(join(studio.dataDir, "claude-official"));
    await expect(studio.api("POST", "/api/channels", { kind: "dsh", label: "relay", baseUrl: "http://relay.example" })).rejects.toThrow(/HTTPS/);
    await page.getByRole("button", { name: "设置" }).click();
    const dialog = page.getByRole("dialog", { name: "设置" });
    await dialog.getByRole("tab", { name: "模型" }).click();
    await dialog.locator('[data-id="codex-default"][data-testid="channel-nav"]').click();
    await expect(dialog.getByTestId("channel-endpoint-url")).toHaveText("https://chatgpt.com/backend-api/codex");
    const account = dialog.getByTestId("chatgpt-account");
    await account.getByRole("button", { name: "检查登录" }).click();
    await expect(account).toContainText("尚未登录 ChatGPT", { timeout: 20_000 });
    await screenshot(app, "studio", "mac-gpt-official", page);
    await dialog.locator('[data-id="claude-subscription"][data-testid="channel-nav"]').click();
    await expect(dialog.getByTestId("channel-endpoint-url")).toHaveText("https://api.anthropic.com");
    const accounts = dialog.getByTestId("claude-accounts");
    await accounts.getByRole("button", { name: "检查登录" }).click();
    await expect(accounts).toContainText("没有登录");
    await expect(accounts.getByRole("button", { name: "登录 Claude" })).toBeVisible();
    await screenshot(app, "studio", "mac-claude-official", page);
  } finally {
    await studio.close();
  }
});

test("Mac: DeepSeek Harness uses the selected relay model and its own key through the bundled ACP launcher", async () => {
  const desktop = "/Applications/DeepSeek Harness.app";
  test.skip(process.platform !== "darwin" || !existsSync(join(desktop, "Contents/Resources/runtime/cli/bin/dsh")), "需要本机 DeepSeek Harness；对话只发到回环地址");
  const studio = await isolatedStudio(desktop);
  const { page, app } = studio;
  const mock = await startMockAnthropic();
  const model = "deepseek/deepseek-v4-pro";
  const names = [model, "deepseek-flash", "skip-me"];
  const seen: string[] = [];
  const server = createServer((req, res) => {
    const key = req.headers["x-api-key"] ?? req.headers.authorization?.replace(/^Bearer /, "");
    if (key !== "mock-only-dsh") return void res.writeHead(403).end();
    if (req.method === "GET" && req.url === "/anthropic/v1/models") {
      seen.push("list");
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: names.map((id) => ({ id })) }));
    } else if (req.method === "POST" && req.url?.split("?")[0] === "/anthropic/v1/messages") {
      seen.push("message");
      const post = request(`${mock.baseUrl}/v1/messages`, { method: "POST" }, (reply) => { res.writeHead(reply.statusCode!, reply.headers); reply.pipe(res); });
      post.on("error", () => res.writeHead(502).end());
      req.pipe(post);
    } else res.writeHead(404).end();
  });
  try {
    await listenInStudioRange(server);
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/anthropic`;
    const profile = (await studio.api<StateSnapshot>("GET", "/api/state")).profiles.find((p) => p.id === "dsh-deepseek");
    expect(profile?.runtime).toBe("dsh");
    expect(profile?.unavailable).toBeUndefined();
    await page.getByRole("button", { name: "设置" }).click();
    const dialog = page.getByRole("dialog", { name: "设置" });
    await dialog.getByRole("tab", { name: "模型" }).click();
    await dialog.locator('[data-id="dsh-deepseek"][data-testid="channel-nav"]').click();
    await expect(dialog.getByTestId("dsh-desktop")).toContainText(desktop);
    await expect(dialog.getByTestId("dsh-auth-account")).toHaveAttribute("aria-pressed", "true");
    await expect(dialog.getByTestId("dsh-auth-key")).toBeVisible();
    await screenshot(app, "studio", "mac-dsh-official", page);
    await dialog.getByTestId("channel-add-dsh").click();
    const add = page.getByTestId("channel-dialog");
    await add.getByTestId("channel-label").fill("DeepSeek 本地测试");
    await add.getByTestId("channel-url").fill(baseUrl);
    await add.getByTestId("channel-key").fill("mock-only-dsh");
    await expect(add.getByTestId("balance-deepseek")).toHaveCount(0);
    await add.getByTestId("picker-refresh").click();
    await expect(add.getByRole("checkbox", { name: "skip-me" })).not.toBeChecked();
    await expect(add.getByTestId("channel-save")).toBeDisabled();
    await add.getByRole("checkbox", { name: model }).check();
    await add.getByRole("checkbox", { name: "deepseek-flash" }).check();
    await expect(add.getByTestId("channel-image-models").getByRole("button", { name: /deepseek-flash/ })).toHaveAttribute("aria-pressed", "true");
    await screenshot(app, "studio", "mac-dsh-add", page);
    await add.getByTestId("channel-save").click();
    await expect(add).toHaveCount(0);
    await expect(dialog.getByTestId("model-order-row")).toHaveCount(2, { timeout: 20_000 });
    await dialog.getByTestId("fetch-models").click();
    const edit = page.getByTestId("channel-model-dialog");
    await expect(edit.getByRole("checkbox", { name: "skip-me" })).not.toBeChecked();
    await expect(edit.getByRole("checkbox", { name: model })).toBeChecked();
    await expect(edit).not.toContainText("deepseek-official/");
    await edit.getByRole("checkbox", { name: "deepseek-flash" }).uncheck();
    await edit.getByTestId("save-models").click();
    await expect(dialog.getByTestId("model-order-row")).toHaveCount(1);
    const [saved] = await studio.api<ModelChannel[]>("GET", "/api/channels");
    expect(saved).toMatchObject({ models: [model], imageModels: [], baseUrl, keySaved: true });
    const choices = await studio.api<ProfileChoices>("GET", `/api/profiles/${saved!.id}/choices`);
    expect(choices.models[0]?.efforts).toContain("high");
    expect(seen).toEqual(["list", "list"]);
    await screenshot(app, "studio", "mac-dsh-channel", page);
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "+ 新任务" }).click();
    await page.getByTestId("all-models").click();
    const group = page.getByTestId("model-drawer").getByRole("group", { name: "DeepSeek 本地测试" });
    await expect(group.getByRole("button")).toHaveCount(1);
    await group.getByRole("button").click();
    await page.getByLabel("第一句话").fill("test DSH local relay");
    await page.getByRole("button", { name: /^开始/ }).click();
    await expect(page.getByTestId("msg-agent").last()).toContainText("MOCK:", { timeout: 25_000 });
    expect(seen).toEqual(["list", "list", "message"]);
    expect(mock.requests[0]?.body.model).toBe(model);
  } finally {
    await studio.close();
    server.closeAllConnections();
    server.close();
    await mock.close();
  }
});
