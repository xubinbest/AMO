import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

// Both Studio and Notes use the signed app's helper. In a checkout account is a sibling
// of host, in a packaged app it's in node_modules/@amo-studio/account.
const helper = fileURLToPath(new URL(import.meta.url.includes("/node_modules/")
  ? "../../../../packages/host/dist/amo-keychain" : "../../host/dist/amo-keychain", import.meta.url));

function access(op: "write" | "read" | "remove", id: string, data = ""): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(helper, [op, id], { env: {}, timeout: 30_000, maxBuffer: 65536 }, (err, stdout) => {
      if (err) reject(new Error("无法访问 macOS 钥匙串，请解锁钥匙串并允许 amo-keychain 访问，然后重新登录。"));
      else resolve(stdout);
    });
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(data);
  });
}

// Bind the reference to the account and server. Editing the address in the file must
// never send an existing Keychain token to another server.
export function teamKeychain(server: string, name: string, run = access) {
  const prefix = "AgentMonitorOverlay/team/" + createHash("sha256").update(JSON.stringify([server, name])).digest("hex") + "/";
  const id = (ref: string) => {
    if (!/^keychain:[0-9a-f-]{36}$/.test(ref)) throw new Error("团队账号的钥匙串记录无效，请重新登录。");
    return prefix + ref.slice(9);
  };
  return {
    async protect(text: string) {
      const ref = "keychain:" + randomUUID();
      await run("write", id(ref), text);
      return ref;
    },
    unprotect: (ref: string) => run("read", id(ref)),
    remove: (ref: string) => run("remove", id(ref)),
  };
}
