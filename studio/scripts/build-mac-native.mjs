import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Built once with the Command Line Tools, never on the user's first launch. No Electron ABI dependency.
if (process.platform === "darwin") {
  build("host", "keychain.m", "amo-keychain", ["Foundation", "Security"]);
  build("app", "mac-access.m", "amo-mac-access", ["AppKit", "Network"]);
}

function build(pkg, name, executable, frameworks) {
  const root = fileURLToPath(new URL(`../packages/${pkg}/`, import.meta.url));
  const source = join(root, "native", name);
  const bin = join(root, "dist", executable);
  if (!existsSync(bin) || statSync(bin).mtimeMs < Math.max(statSync(source).mtimeMs, statSync(fileURLToPath(import.meta.url)).mtimeMs)) {
    mkdirSync(join(root, "dist"), { recursive: true });
    const temp = `${bin}.${process.pid}`;
    try {
      execFileSync("/usr/bin/xcrun", ["clang", "-Os", "-fobjc-arc", "-arch", process.arch === "arm64" ? "arm64" : "x86_64", ...frameworks.flatMap((f) => ["-framework", f]), source, "-o", temp], { stdio: "inherit" });
      renameSync(temp, bin);
    } finally {
      rmSync(temp, { force: true });
    }
  }
}
