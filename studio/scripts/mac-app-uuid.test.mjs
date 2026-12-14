import { expect, it } from "vitest";
import { withAppUuid } from "./mac-app-uuid.mjs";

function sample() {
  const exe = Buffer.alloc(80);
  // 64-bit executable with one other command before LC_UUID and a trailing payload.
  [0xfeedfacf, 0, 0, 2, 2, 32, 0, 0, 0x99, 8, 0x1b, 24].forEach((word, i) => exe.writeUInt32LE(word, i * 4));
  return exe;
}

it("工作台与便签的 UUID 各自稳定，只改动 UUID 字段，保留 Electron 原件", () => {
  const src = sample();
  const app = withAppUuid(src, "local.amo.studio", "1");
  expect(withAppUuid(src, "local.amo.studio", "1")).toEqual(app);
  expect(withAppUuid(src, "local.amo.studio.notes", "1")).not.toEqual(app);
  expect(withAppUuid(src, "local.amo.studio", "2")).not.toEqual(app);
  expect(src).toEqual(sample());
  expect(app.subarray(48, 64).toString("hex")).toMatch(/^[a-f0-9]{12}5...([89ab]).{15}$/);
  expect(app.fill(0, 48, 64)).toEqual(src);
});

it("不在无法辨认、截断、重复或缺失 UUID 的文件上继续签名", () => {
  const apply = (src) => withAppUuid(src, "local.amo.studio", "1");
  expect(() => apply(Buffer.alloc(64))).toThrow(/Mach-O/);
  expect(() => apply(sample().subarray(0, 58))).toThrow(/越界/);
  const invalid = sample();
  invalid.writeUInt32LE(0, 36);
  expect(() => apply(invalid)).toThrow(/长度/);
  const absent = sample();
  absent.writeUInt32LE(0x98, 40);
  expect(() => apply(absent)).toThrow(/LC_UUID/);
  const duplicate = sample();
  duplicate.writeUInt32LE(48, 20);
  duplicate.writeUInt32LE(0x1b, 32);
  duplicate.writeUInt32LE(24, 36);
  duplicate.writeUInt32LE(0x1b, 56);
  duplicate.writeUInt32LE(24, 60);
  expect(() => apply(duplicate)).toThrow(/重复/);
});
