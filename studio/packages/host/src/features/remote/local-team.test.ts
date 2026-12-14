import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { RelayStore, startRelayServer } from "@amo-studio/relay";
import { removeTempDir } from "@amo-studio/testkit";
import { TeamLink } from "../../core/teamlink.js";
import { LocalTeam } from "./local-team.js";

it("the platform form can join a separate team without opening a listener or returning the bearer token", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amo-local-team-"));
  const store = new RelayStore(":memory:");
  const relay = await startRelayServer({ store, host: "127.0.0.1", passphrase: "invite" });
  const team = new TeamLink();
  let token = "";
  team.start({ env: { AMO_HOME: dir }, protector: {
    async protect(key) { token = key; return "ref"; },
    async unprotect() { return token; },
  } });
  const local = new LocalTeam({ dataDir: join(dir, "relay") }, team);
  try {
    expect(local.state()).toMatchObject({ running: false, addresses: [] });
    expect(() => local.invite()).toThrow("先启动");
    await expect(local.toggle("true")).rejects.toThrow("启动或停止");
    await expect(local.check("http://user:password@localhost")).rejects.toThrow("地址");
    await expect(local.check(relay.url)).resolves.toMatchObject({ invite: true, local: false });
    const user = { name: "小王", server: relay.url, password: "my-password", register: true };
    await expect(local.authenticate(user)).rejects.toThrow("邀请口令");
    expect(team.account).toBeNull();
    expect(await local.authenticate({ ...user, passphrase: "invite" })).toEqual({ ok: true });
    expect(team.account?.name).toBe(user.name);
    expect(token).toBeTruthy();
    const file = readFileSync(join(dir, "account.json"), "utf8");
    expect(file).not.toContain(token);
    expect(file).not.toContain(user.password);
    expect(store.memberByKey(token)).toBe(user.name);
    await expect(local.authenticate(user)).rejects.toThrow("先退出登录");
    await local.authenticate(null);
    expect(team.account).toBeNull();
    expect(store.memberByKey(token)).toBeNull();
    await local.authenticate({ ...user, register: false });
    expect(team.account?.server).toBe(relay.url);
    expect(local.state().running).toBe(false);
  } finally {
    team.stop();
    await relay.close();
    store.close();
    await removeTempDir(dir);
  }
});
