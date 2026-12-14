import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agyEnv, agyLaunchEnv, resolveAgy } from "./install.js";

describe("agyEnv", () => {
  it("turns agy's own updater off with \"true\" (R5-15: agy 1.5.27 does not take \"1\") and leaves Google's variables out", () => {
    const env = agyEnv({ PATH: "C:\\bin", GEMINI_API_KEY: "k", Google_Cloud_Project: "p", AGY_CLI_DISABLE_AUTO_UPDATE: "1" });
    expect(env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true");
    expect(env).toEqual({ PATH: "C:\\bin", AGY_CLI_DISABLE_AUTO_UPDATE: "true" });
  });
});

describe.runIf(process.platform === "darwin")("official Antigravity CLI", () => {
  it("ignores credentials, login redirects and file-storage overrides from the Host", () => {
    expect(agyEnv({ HOME: "/home/m", PATH: "/usr/bin:/bin", AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1", GEMINI_API_KEY: "test", GOOGLE_APPLICATION_CREDENTIALS: "test", DYLD_INSERT_LIBRARIES: "test", ANTIGRAVITY_API_KEY: "test", CLOUDSDK_CONFIG: "test", BROWSER: "test", AMO_STUDIO_AGY: "/other/agy" })).toEqual({ HOME: "/home/m", PATH: "/usr/bin:/bin", AGY_CLI_DISABLE_AUTO_UPDATE: "true" });
  });

  it("prefers the environment over a saved path and rejects unsigned files without executing them", () => {
    const dir = mkdtempSync(join(tmpdir(), "amo agy "));
    try {
      const exe = join(dir, "agy");
      const marker = join(dir, "ran");
      writeFileSync(exe, `#!/bin/sh\ntouch '${marker}'\necho 1.5.30\n`, { mode: 0o755 });
      const store = { getKv: () => ({ value: exe }) };
      const env = agyLaunchEnv(store, { PATH: "/usr/bin:/bin" });
      expect(env.AMO_STUDIO_AGY).toBe(exe);
      expect(agyLaunchEnv(store, { AMO_STUDIO_AGY: "/chosen/agy" }).AMO_STUDIO_AGY).toBe("/chosen/agy");
      expect(resolveAgy(env)).toMatchObject({ error: expect.stringContaining("签名") });
      expect(resolveAgy({ AMO_STUDIO_AGY: "agy" })).toMatchObject({ error: expect.stringContaining("绝对路径") });
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
