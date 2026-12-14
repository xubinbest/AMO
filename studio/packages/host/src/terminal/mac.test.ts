import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MacTerminalLauncher } from "./mac.js";
import { terminalProgram } from "./launcher.js";

// Run the exact .command script in zsh without opening a window or touching any account.
describe.runIf(process.platform === "darwin")("macOS terminal bridge", () => {
  const temp: string[] = [];
  afterEach(() => { for (const dir of temp.splice(0)) rmSync(dir, { recursive: true, force: true }); });

  it("passes arguments literally and secrets only to the child; stops and reclaims once", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "AMO 空 格'"));
    temp.push(cwd);
    let dir = "";
    const launcher = new MacTerminalLauncher((file) => {
      dir = dirname(file);
      expect(statSync(dir).mode & 0o077).toBe(0);
      expect(readFileSync(file, "utf8")).not.toMatch(/mock-value|PRIVATE_KEY|should-not-run/);
      spawn("/bin/zsh", ["-f", file], { stdio: "ignore" });
    });
    const script = 'require("node:fs").writeFileSync("ready", JSON.stringify([process.env.PRIVATE_KEY === "mock-value", process.env.ELECTRON_RUN_AS_NODE, process.argv[1]])); setInterval(() => {}, 2000);';
    const arg = "中文 '$(touch should-not-run)' $HOME";
    const handle = launcher.launch({ ...terminalProgram(process.execPath, ["-e", script, arg]), cwd, title: "AMO", track: true, envMode: "replace", env: { PRIVATE_KEY: "mock-value" } })!;
    let ended = 0;
    const done = new Promise<void>((resolve) => handle.onExit(() => { ended++; resolve(); }));
    try {
      await expect.poll(() => existsSync(join(cwd, "ready")), { timeout: 5000 }).toBe(true);
      expect(handle.running).toBe(true);
      expect(JSON.parse(readFileSync(join(cwd, "ready"), "utf8"))).toEqual([true, null, arg]);
      expect(existsSync(join(cwd, "should-not-run"))).toBe(false);
    } finally {
      handle.kill();
      await done;
    }
    handle.kill();
    expect(handle.running).toBe(false);
    expect(ended).toBe(1);
    expect(existsSync(dir)).toBe(false);
  }, 12_000);

  it("passes the Codex attachment to an independent terminal without leaving its launcher behind", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "amo-untracked-"));
    temp.push(cwd);
    let dir = "";
    const launcher = new MacTerminalLauncher((file) => {
      dir = dirname(file);
      expect(readFileSync(file, "utf8")).not.toContain("mock-attachment");
      spawn(file, [], { stdio: "ignore" });
    });
    const script = 'if (process.env.ATTACH === "mock-attachment") require("node:fs").writeFileSync("ok", "");';
    expect(launcher.launch({ ...terminalProgram(process.execPath, ["-e", script]), env: { ATTACH: "mock-attachment" }, cwd, title: "Codex" })).toBeUndefined();
    await expect.poll(() => existsSync(join(cwd, "ok")) && !existsSync(dir), { timeout: 5000 }).toBe(true);
  });

  it("reclaims on natural exit and cleans up a failed or cancelled open", async () => {
    let file = "";
    const request = { ...terminalProgram("/usr/bin/true"), env: {}, cwd: tmpdir(), title: "test", track: true };
    const done = new MacTerminalLauncher((f) => { file = f; spawn(f, [], { stdio: "ignore" }); }).launch(request)!;
    await new Promise<void>((resolve) => done.onExit(resolve));
    expect(existsSync(dirname(file))).toBe(false);
    const waiting = new MacTerminalLauncher((f) => { file = f; }).launch(request)!;
    waiting.kill();
    expect(existsSync(dirname(file))).toBe(false);
    expect(() => new MacTerminalLauncher((f) => { file = f; throw new Error("failed"); }).launch(request)).toThrow("Terminal.app");
    expect(existsSync(dirname(file))).toBe(false);
  });
});
