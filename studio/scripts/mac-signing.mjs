import { execFileSync } from "node:child_process";

export function selectIdentity(requested, identities) {
  if (requested?.trim()) return requested.trim();
  const choices = identities.split("\n").flatMap((line) => {
    const match = line.match(/^\s*\d+\)\s+([A-Fa-f0-9]{40})\s+"(?:Apple Development|Developer ID Application):/);
    return match ? [match[1]] : [];
  });
  if (choices.length > 1) throw new Error("找到多个 Apple 代码签名身份，请用 AMO_MAC_SIGN_IDENTITY 指定这台 Mac 固定使用的身份。");
  return choices[0] ?? "-";
}

export function macIdentity() {
  const requested = process.env.AMO_MAC_SIGN_IDENTITY;
  const identities = requested?.trim() ? "" : execFileSync("/usr/bin/security", ["find-identity", "-v", "-p", "codesigning"], { encoding: "utf8" });
  const identity = selectIdentity(requested, identities);
  if (identity === "-") console.warn("⚠ AMO Studio 使用临时签名。更新后 macOS 可能重新询问本地网络、文件夹和钥匙串权限。建议安装固定的 Apple 开发签名证书。");
  return identity;
}

// Ask codesign to evaluate the actual designated requirement. Certificate renewal within the same
// identity is allowed. An ad-hoc build has only a cdhash and cannot provide continuity.
export function verifyUpgrade(previous, next) {
  const raw = execFileSync("/usr/bin/codesign", ["-d", "-r-", previous], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const requirement = raw.match(/^#?\s*designated => (.+)$/m)?.[1];
  if (!requirement) throw new Error("无法确认已安装版本的签名身份，已保留原应用。");
  if (requirement.startsWith("cdhash ")) return;
  try {
    execFileSync("/usr/bin/codesign", ["--verify", "-R=" + requirement, next], { stdio: "pipe" });
  } catch {
    throw new Error("更新包无法通过已安装版本的签名身份检查。请使用原团队、原类型的签名证书，避免丢失 macOS 授权。已保留原应用。");
  }
}
