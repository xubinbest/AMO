// Run with the packaged app's Node runtime, e.g. ELECTRON_RUN_AS_NODE=1
// "release/mac/AMO Studio.app/Contents/MacOS/AMO Studio" scripts/smoke-mac-team.mjs
// One disposable account on loopback. Uses a fresh Keychain reference and logs out in finally.
import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

assert.ok(process.platform === "darwin" && process.versions.electron, "请使用打包后的 macOS Studio 运行此检查。");
const app = resolve(process.execPath, "../../Resources/app");
const { TeamLink } = await import(join(app, "packages/host/dist/core/teamlink.js"));
const { LocalTeam } = await import(join(app, "packages/host/dist/features/remote/local-team.js"));
const { listenInStudioRange } = await import(join(app, "packages/host/dist/net.js"));
const { readAccount, logout } = await import(join(app, "node_modules/@amo-studio/account/dist/index.js"));
const dataDir = mkdtempSync(join(tmpdir(), "amo-mac-team-"));
const env = { AMO_HOME: join(dataDir, "team") };
const file = join(env.AMO_HOME, "account.json");
const probe = createServer();
const testPort = await listenInStudioRange(probe);
const team = new TeamLink();
team.start({ env });
const local = new LocalTeam({ dataDir: join(dataDir, "relay"), testPort }, team);
try {
  assert.equal(local.state().running, false);
  await assert.rejects(local.toggle(true), /已被占用/);
  await new Promise((resolve) => probe.close(resolve));
  const { local: server } = await local.toggle(true);
  const invite = local.invite();
  const user = { server, name: "smoke", password: randomUUID() };
  assert.equal((await local.check(server)).invite, true);
  assert.deepEqual(await local.authenticate({ ...user, register: true }), { ok: true });
  assert.equal(team.account?.name, user.name);
  const stored = readFileSync(file, "utf8");
  assert.ok(!stored.includes(team.account.key) && !stored.includes(user.password));
  assert.equal((await readAccount({ env }))?.key, team.account.key);
  await local.authenticate(null);
  assert.equal(team.account, null);
  assert.ok(!existsSync(file));
  await local.toggle(false);
  await assert.rejects(fetch(server + "/api/health"));
  await local.toggle(true);
  assert.notEqual(local.invite(), invite);
  await local.authenticate({ ...user, register: false });
  assert.equal(team.account?.name, user.name);
  console.log("macOS team relay, restart and Keychain OK");
} finally {
  if (probe.listening) probe.close();
  team.stop();
  try {
    if (existsSync(file)) await logout({ env });
  } finally {
    await local.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}
