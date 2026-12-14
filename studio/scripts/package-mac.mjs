import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { macIdentity } from "./mac-signing.mjs";
import { withAppUuid } from "./mac-app-uuid.mjs";
import { studio } from "./amo-tools.mjs";

const run = (command, ...args) => execFileSync(`/usr/bin/${command}`, args, { stdio: "inherit" });

let identity;
const sign = (path, id) => run("codesign", "--force", "--sign", identity, ...(id ? ["--identifier", id] : []), path);

function finishApp(bundle, executable, id, version, usage) {
  const contents = join(bundle, "Contents");
  const plist = join(contents, "Info.plist");
  run("plutil", "-replace", "CFBundleIdentifier", "-string", id, plist);
  run("plutil", "-replace", "NSLocalNetworkUsageDescription", "-string", usage, plist);
  const launcher = join(contents, "MacOS", executable);
  writeFileSync(launcher, withAppUuid(readFileSync(launcher), id, version));
  sign(bundle, id);
  run("codesign", "--verify", "--deep", "--strict", bundle);
}

// Notes outlives Studio. If it used the main executable, Launch Services would direct a
// subsequent Finder double-click to the hidden Notes process instead of opening Studio.
// Give it its own bundle identity while sharing the runtime and the checked application tree.
function bundleNotes(contents, name, version) {
  const helper = join(contents, "Helpers", "AMO Notes.app");
  const dir = join(helper, "Contents");
  const resources = join(dir, "Resources");
  const app = join(resources, "app");
  const plist = join(dir, "Info.plist");
  mkdirSync(join(dir, "MacOS"), { recursive: true });
  mkdirSync(app, { recursive: true });
  copyFileSync(join(contents, "MacOS", name), join(dir, "MacOS", "AMO Notes"));
  copyFileSync(join(contents, "Info.plist"), plist);
  copyFileSync(join(contents, "Resources", "electron.icns"), join(resources, "electron.icns"));
  for (const [key, value] of Object.entries({ CFBundleName: "AMO Notes", CFBundleDisplayName: "AMO 便签", CFBundleExecutable: "AMO Notes" })) {
    run("plutil", "-replace", key, "-string", value, plist);
  }
  run("plutil", "-insert", "LSUIElement", "-bool", "true", plist);
  // A symlink leaving the nested bundle invalidates its signature. On APFS the runtime
  // is a copy-on-write clone, including the framework's own version symlinks.
  execFileSync("/bin/cp", ["-cR", join(contents, "Frameworks"), join(dir, "Frameworks")]);
  writeFileSync(join(app, "package.json"), JSON.stringify({ name: "amo-notes", productName: "AMO 便签", version, type: "module", main: "launch.js" }));
  writeFileSync(join(app, "launch.js"), 'await import("../../../../../Resources/app/packages/notes/dist/main.js");\n');
  finishApp(helper, "AMO Notes", "local.amo.studio.notes", version, "用于连接你在便签中配置的局域网服务。");
}

/** Wrap the same checked production tree as Windows. Stage beside the destination so a failed build
 * leaves the last working app alone. `ditto` preserves the symlinks inside Electron Framework. */
export function bundleMac(stage, name, version) {
  identity = macIdentity();
  const runtime = join(studio, "node_modules", "electron", "dist");
  const bundle = join(stage, `${name}.app`);
  const contents = join(bundle, "Contents");
  const resources = join(contents, "Resources");
  const plist = join(contents, "Info.plist");
  run("ditto", join(runtime, "Electron.app"), bundle);
  renameSync(join(contents, "MacOS", "Electron"), join(contents, "MacOS", name));
  rmSync(join(resources, "default_app.asar"));
  renameSync(join(stage, "resources", "app"), join(resources, "app"));
  sign(join(resources, "app", "packages", "app", "dist", "amo-mac-access"), "local.amo.studio.mac-access");
  sign(join(resources, "app", "packages", "host", "dist", "amo-keychain"), "local.amo.studio.keychain");
  for (const file of ["LICENSE", "LICENSES.chromium.html"]) copyFileSync(join(runtime, file), join(resources, file));
  run("plutil", "-remove", "ElectronAsarIntegrity", plist);
  const info = { CFBundleExecutable: name, CFBundleName: name, CFBundleDisplayName: name, CFBundleVersion: version, CFBundleShortVersionString: version };
  for (const [key, value] of Object.entries(info)) run("plutil", "-replace", key, "-string", value, plist);
  const icons = join(stage, "Studio.iconset");
  mkdirSync(icons);
  for (const size of [16, 32, 128, 256, 512]) {
    for (const scale of [1, 2]) {
      const file = join(icons, `icon_${size}x${size}${scale === 2 ? "@2x" : ""}.png`);
      run("sips", "-Z", String(size * scale), join(studio, "packages", "app", "assets", "icon.png"), "--out", file);
    }
  }
  run("iconutil", "-c", "icns", icons, "-o", join(resources, "electron.icns"));
  // Electron's npm runtime can be linker-signed only. Seal nested bundles first, then the app.
  // Sign the two launchers separately after copying the unmodified Electron launcher into Notes.
  const frameworks = join(contents, "Frameworks");
  for (const entry of readdirSync(frameworks)) {
    if (/\.(app|framework)$/.test(entry)) sign(join(frameworks, entry));
  }
  bundleNotes(contents, name, version);
  finishApp(bundle, name, "local.amo.studio", version, "用于连接你配置的局域网 MCP 服务、模型和团队中转服务器。");
  const target = join(dirname(stage), `${name}.app`);
  rmSync(target, { recursive: true, force: true });
  renameSync(bundle, target);
  return target;
}
