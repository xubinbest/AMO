import { createHash } from "node:crypto";

// macOS local network privacy uses the main executable UUID (Apple TN3179).
// Electron's launcher is shared across unrelated products. Give each staged
// launcher its own UUID v5, reproducible for the same runtime, app and version.
export function withAppUuid(binary, bundleId, version) {
  // package:mac only ships the native architecture (little-endian Mach-O 64).
  if (binary.length < 32 || binary.readUInt32LE(0) !== 0xfeedfacf || binary.readUInt32LE(12) !== 2) {
    throw new Error("需要单架构 64 位 Mach-O 可执行文件");
  }
  const count = binary.readUInt32LE(16);
  const end = 32 + binary.readUInt32LE(20);
  let offset = 32, uuid;
  for (let i = 0; i < count; i++) {
    if (end > binary.length || offset + 8 > end) throw new Error("Mach-O 加载命令越界");
    const cmd = binary.readUInt32LE(offset);
    const size = binary.readUInt32LE(offset + 4);
    if (size < 8 || size % 8 || offset + size > end) throw new Error("Mach-O 加载命令长度异常");
    if (cmd === 0x1b) { // LC_UUID
      if (size !== 24 || uuid !== undefined) throw new Error("Mach-O 的 LC_UUID 异常或重复");
      uuid = offset + 8;
    }
    offset += size;
  }
  if (offset !== end || uuid === undefined) throw new Error("找不到有效的 Mach-O LC_UUID");
  const namespace = binary.subarray(uuid, uuid + 16);
  const id = createHash("sha1").update(namespace).update(bundleId + "\0" + version).digest();
  id[6] = (id[6] & 0x0f) | 0x50;
  id[8] = (id[8] & 0x3f) | 0x80;
  const out = Buffer.from(binary);
  id.copy(out, uuid, 0, 16);
  return out;
}
