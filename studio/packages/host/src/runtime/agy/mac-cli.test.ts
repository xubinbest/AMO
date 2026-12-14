import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { checkMacAgy, resetMacAgyCheck } from "./mac-cli.js";

const child = vi.hoisted(() => ({ execFileSync: vi.fn(), spawnSync: vi.fn() }));
vi.mock("node:child_process", async (original) => ({ ...await original<typeof import("node:child_process")>(), ...child }));

it.runIf(process.platform === "darwin")("recognizes the signed CLI's ACP help on stderr only after a successful exit", () => {
  const dir = mkdtempSync(join(tmpdir(), "amo agy help "));
  try {
    const exe = join(dir, "agy");
    writeFileSync(exe, "fixture", { mode: 0o755 });
    const version = { status: 0, stdout: "1.5.30", stderr: "" };
    const help = { status: 0, stdout: "", stderr: "Usage: agy acp [flags]\nStart the Agent Client Protocol (ACP) stdio server" };
    child.spawnSync.mockReturnValueOnce(version).mockReturnValueOnce(help);
    expect(checkMacAgy(exe, {}, "1.5.0")).toMatchObject({ version: "1.5.30" });
    expect(child.execFileSync.mock.invocationCallOrder[0]).toBeLessThan(child.spawnSync.mock.invocationCallOrder[0]!);
    expect(child.spawnSync.mock.calls.map((call) => call[1])).toEqual([["--version"], ["acp", "--help"]]);
    resetMacAgyCheck();
    child.spawnSync.mockReturnValueOnce(version).mockReturnValueOnce({ ...help, status: 1 });
    expect(checkMacAgy(exe, {}, "1.5.0")).toHaveProperty("error");
  } finally {
    resetMacAgyCheck();
    rmSync(dir, { recursive: true, force: true });
  }
});
