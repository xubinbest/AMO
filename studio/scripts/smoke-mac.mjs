// Exercise normal startup (not AMO_STUDIO_TEST, which suppresses the real Notes process).
// Only the model, credentials and the modal system picker are substituted. No personal data or global hotkey.
import { strict as assert } from "node:assert";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { _electron } from "playwright";
import { startMockModel, MOCK_MODEL_CATALOG } from "@amo-studio/testkit";
import { lookAtHost } from "@amo-studio/locate/studio-host";
import { studio } from "./amo-tools.mjs";

const bundle = join(studio, "release/mac/AMO Studio.app");
const exe = join(bundle, "Contents/MacOS/AMO Studio");
assert.ok(process.platform === "darwin" && existsSync(exe), "在 Mac 上先运行 npm run package:mac");
const notesExe = join(bundle, "Contents/Helpers/AMO Notes.app/Contents/MacOS/AMO Notes");
// Catch accidental reuse of Electron's identity before starting any background processes.
function launcherUuid(path) {
  const description = execFileSync("/usr/bin/dwarfdump", ["--uuid", path], { encoding: "utf8" });
  const id = description.match(/^UUID: ([0-9a-f-]{36}) /i)?.[1];
  assert.ok(id, path);
  return id.toLowerCase();
}
const stock = join(studio, "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
assert.equal(new Set([stock, exe, notesExe].map(launcherUuid)).size, 3, "工作台、便签和 Electron 应各用独立的 UUID");
for (const path of [bundle, join(bundle, "Contents/Helpers/AMO Notes.app")]) {
  const usage = execFileSync("/usr/bin/plutil", ["-extract", "NSLocalNetworkUsageDescription", "raw", join(path, "Contents/Info.plist")], { encoding: "utf8" });
  assert.ok(usage.trim(), path);
}

const root = mkdtempSync(join(tmpdir(), "amo-mac-smoke-"));
const data = join(root, "test data 中文");
const notes = join(root, "notes");
mkdirSync(notes);
mkdirSync(data);
writeFileSync(join(notes, "settings.json"), JSON.stringify({ shortcut: "", useTodo: false }));
const server = await startMockModel();
const env = {
  PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: root, USER: process.env.USER, LOGNAME: process.env.LOGNAME, TMPDIR: tmpdir(), LANG: "en_US.UTF-8",
  AMO_STUDIO_DATA_DIR: data, AMO_STUDIO_HOME: data, AMO_HOME: join(root, "account"), AMO_LOCAL_HOME: join(root, "local"), AMO_NOTES_HOME: notes,
  AMO_STUDIO_PORT: "0", AMO_STUDIO_TEST_PROVIDER_URL: server.baseUrl, AMO_STUDIO_TEST_CATALOG: MOCK_MODEL_CATALOG,
  AMO_STUDIO_TEST_CODEX_HOME: join(root, "codex"), CODEX_HOME: join(root, "codex"), CLAUDE_CONFIG_DIR: join(root, "claude"),
};
const read = (path) => JSON.parse(readFileSync(path, "utf8"));
async function wait(check, label) {
  for (let n = 0; n < 120; n++) {
    if (check()) return;
    await delay(125);
  }
  throw new Error(`timeout: ${label}`);
}
const runningNotes = join(notes, "running.json");
const hostFile = join(data, "host.json");
const shellFile = join(data, "shell.json");
const hostLock = join(data, "host.lock");
let app;
async function boot() {
  app = await _electron.launch({ executablePath: exe, env, cwd: "/", args: [], timeout: 20_000 });
  await wait(() => existsSync(hostFile) && existsSync(runningNotes), "resident Host and Notes");
  const host = read(hostFile);
  const nw = read(runningNotes);
  assert.equal(nw.exe, notesExe);
  assert.match(nw.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  const status = await fetch(`${nw.url}/api/notes`, { headers: { authorization: `Bearer ${nw.token}` }, signal: AbortSignal.timeout(3000) });
  assert.ok(status.ok);
  const workbench = () => app.windows().find((w) => w.url() === host.url + "/");
  await wait(workbench, "workbench");
  const page = workbench();
  await page.getByTestId("host-status").waitFor({ timeout: 12_000 });
  const state = await app.evaluate(({ app, Menu }) => ({
    packaged: app.isPackaged, name: app.getName(), edit: Menu.getApplicationMenu().items.some((i) => i.role === "editmenu"), data: app.getPath("userData"),
  }));
  assert.deepEqual(state, { packaged: true, name: "AMO Studio", edit: true, data: join(data, "electron") });
  assert.equal((await lookAtHost(data)).kind, "running");
  assert.equal(await page.evaluate(() => !!window.amo.pickDirectory && !window.amo.folders), true);
  // Keep the actual IPC handler and check the options passed to Electron without waiting for a human.
  await app.evaluate(({ dialog }) => {
    dialog.showOpenDialog = async (opts) => {
      if (!opts.properties.includes("openDirectory") || !opts.properties.includes("createDirectory")) throw new Error("missing directory options");
      return { canceled: false, filePaths: [opts.defaultPath] };
    };
  });
  assert.equal(await page.evaluate((dir) => window.amo.pickDirectory(dir), data), data);
  await page.screenshot({ path: join(studio, ".tmp/mac/packaged.png") });
  return [host.pid, nw.pid];
}

async function cleanup() {
  if (app) await app.close().catch(() => {});
  try {
    if (existsSync(shellFile)) {
      await promisify(execFile)(exe, ["--amo-quit"], { env, timeout: 8000 });
      await wait(() => !existsSync(shellFile), "Studio cleanup");
    }
    if (existsSync(hostLock) && existsSync(hostFile)) {
      const host = read(hostFile);
      assert.match(host.url, /^http:\/\/127\.0\.0\.1:\d+$/);
      const token = readFileSync(join(data, "host-token"), "utf8").trim();
      await fetch(`${host.url}/api/shutdown`, { method: "POST", signal: AbortSignal.timeout(5000), headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}" }).catch(() => {});
      await wait(() => !existsSync(hostLock), "Host cleanup");
    }
  } finally {
    if (existsSync(runningNotes)) {
      await promisify(execFile)(notesExe, ["--amo-app=notes", "--amo-quit"], { env, timeout: 8000 });
      await wait(() => !existsSync(runningNotes), "Notes cleanup");
    }
  }
}

try {
  const first = await boot();
  await app.close();
  app = null;
  assert.ok(existsSync(hostLock) && existsSync(runningNotes));
  assert.deepEqual(await boot(), first);
  const shell = app.process();
  await app.evaluate(({ Menu }) => Menu.getApplicationMenu().items[0].submenu.items.find((i) => i.label.includes("完全退出")).click());
  await wait(() => !existsSync(hostLock) && shell.exitCode !== null, "Quit from menu");
  app = null;
  assert.ok(existsSync(runningNotes));
  // Unlike launching an executable, Finder can activate a running instance with the same
  // bundle identity instead. It must not send this launch to the hidden Notes process.
  await wait(() => !existsSync(shellFile), "Studio exited");
  const overrides = Object.entries(env).filter(([, v]) => v !== undefined).flatMap(([k, v]) => ["--env", `${k}=${v}`]);
  await promisify(execFile)("/usr/bin/open", ["-g", ...overrides, bundle], { timeout: 8000 });
  await wait(() => existsSync(shellFile) && existsSync(hostLock) && existsSync(hostFile), "Finder relaunch with Notes running");
  assert.equal(read(shellFile).exe, exe);
  assert.equal(read(runningNotes).pid, first[1]);
  assert.equal((await lookAtHost(data)).kind, "running");
} finally {
  try {
    await cleanup();
    rmSync(root, { recursive: true, force: true });
  } catch (err) {
    console.error("隔离的测试目录：", root);
    throw err;
  } finally {
    await server.close();
  }
}
console.log("macOS：启动、目录选择接口、复用 Host 和便签、完全退出、Finder 重新启动及清理通过。");
