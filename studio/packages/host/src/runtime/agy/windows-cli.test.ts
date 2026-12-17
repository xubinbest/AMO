import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { agyLaunchEnv, resetAgyCheck, resolveAgy, windowsAgyPath } from "./install.js";

// Exercise the Windows probe on the Mac as well, without executing anything or searching the user's PATH.
const probe = vi.hoisted(() => ({ spawnSync: vi.fn(), realpathSync: vi.fn(), statSync: vi.fn() }));
vi.mock("node:child_process", async (original) => ({ ...await original<typeof import("node:child_process")>(), spawnSync: probe.spawnSync }));
vi.mock("node:fs", async (original) => ({ ...await original<typeof import("node:fs")>(), realpathSync: probe.realpathSync, statSync: probe.statSync }));

const exe = "C:\\测试 目录\\agy.exe";
const env = { AMO_STUDIO_AGY: exe, PATH: "", GEMINI_API_KEY: "unused" };
const signed = { status: 0, stdout: "verified" };
const version = { status: 0, stdout: "1.5.30", stderr: "" };
const help = { status: 0, stdout: "", stderr: "Start the Agent Client Protocol (ACP) stdio server" };

beforeEach(() => {
  vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
  probe.realpathSync.mockReturnValue(exe);
  probe.statSync.mockReturnValue({ isFile: () => true, size: 123 });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  resetAgyCheck();
});

it("never falls back when the selected program is missing or resolves to a different executable", () => {
  for (const invalid of ["agy.exe", "C:agy.exe", "\\agy.exe", "\\\\host\\share\\agy.exe", "C:\\agy.cmd", "C:\\other.exe", "C:\\agy.exe --help", "C:\\agy.exe:stream\\agy.exe"]) {
    expect(windowsAgyPath(invalid)).toBe(false);
    expect(resolveAgy({ AMO_STUDIO_AGY: invalid })).toHaveProperty("error");
  }
  expect(windowsAgyPath("D:/Google/AGY.EXE")).toBe(true);
  probe.realpathSync.mockReturnValueOnce("C:\\other.exe").mockImplementationOnce(() => { throw new Error("missing"); });
  expect(resolveAgy(env)).toHaveProperty("error");
  expect(resolveAgy(env)).toHaveProperty("error");
  expect(probe.spawnSync).not.toHaveBeenCalled();
});

it("only runs the Windows signature check when the publisher cannot be verified, and checks a replaced file again", () => {
  const file = "C:\\Google's $tools\\agy.exe";
  probe.realpathSync.mockReturnValue(file);
  probe.spawnSync.mockReturnValueOnce({ status: 1, stdout: "" });
  expect(resolveAgy(env)).toMatchObject({ error: expect.stringContaining("签名") });
  expect(probe.spawnSync).toHaveBeenCalledTimes(1);
  const [command, args, options] = probe.spawnSync.mock.calls[0]!;
  expect(command).toMatch(/\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/i);
  expect(args.at(-1)).toContain("Get-AuthenticodeSignature -LiteralPath");
  expect(args.at(-1)).toContain("Google LLC");
  expect(args.join(" ")).not.toContain(file);
  expect(options.env.AMO_AGY_FILE).toBe(file);
  probe.statSync.mockReturnValue({ isFile: () => true, size: 999 });
  probe.spawnSync.mockReturnValueOnce(signed).mockReturnValueOnce(version).mockReturnValueOnce(help);
  expect(resolveAgy(env)).toEqual({ path: file, version: version.stdout });
  expect(probe.spawnSync.mock.calls.map((call) => call[0])).toEqual([command, command, file, file]);
});

it("does not run the executable if it changes while Windows is checking the signature", () => {
  probe.statSync.mockReturnValueOnce({ isFile: () => true, size: 321 });
  probe.spawnSync.mockReturnValueOnce(signed);
  expect(resolveAgy(env)).toHaveProperty("error");
  expect(probe.spawnSync).toHaveBeenCalledTimes(1);
});

it("uses environment, selection, then automatic discovery and rechecks version and ACP on request", () => {
  const saved = { getKv: () => ({ value: exe }) };
  expect(agyLaunchEnv(saved, { AMO_STUDIO_AGY: "D:\\agy.exe" }).AMO_STUDIO_AGY).toBe("D:\\agy.exe");
  expect(agyLaunchEnv(saved, {}).AMO_STUDIO_AGY).toBe(exe);
  expect(agyLaunchEnv({ getKv: () => undefined }, {})).toEqual({});
  probe.spawnSync.mockReturnValueOnce(signed).mockReturnValueOnce(version).mockReturnValueOnce(help);
  expect(resolveAgy(env)).toEqual({ path: exe, version: version.stdout });
  expect(resolveAgy(env)).toEqual({ path: exe, version: version.stdout });
  expect(probe.spawnSync.mock.calls.slice(1).map((call) => call[1])).toEqual([["--version"], ["acp", "--help"]]);
  expect(probe.spawnSync.mock.calls[1]![2]).toMatchObject({ windowsHide: true, env: { AGY_CLI_DISABLE_AUTO_UPDATE: "true" } });
  expect(probe.spawnSync.mock.calls[1]![2].env).not.toHaveProperty("GEMINI_API_KEY");
  resetAgyCheck();
  probe.spawnSync.mockReturnValueOnce(signed).mockReturnValueOnce(version).mockReturnValueOnce({ ...help, status: 1 });
  expect(resolveAgy(env)).toMatchObject({ error: expect.stringContaining("ACP") });
  resetAgyCheck();
  probe.spawnSync.mockReturnValueOnce(signed).mockReturnValueOnce({ ...version, stdout: "1.4.0" });
  expect(resolveAgy(env)).toMatchObject({ error: expect.stringContaining("太旧") });
});
