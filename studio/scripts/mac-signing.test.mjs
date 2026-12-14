import { expect, it } from "vitest";
import { selectIdentity } from "./mac-signing.mjs";

it("只自动选择唯一可用的 Apple 应用身份，保留显式选择并拒绝猜测团队", () => {
  const apple = '  1) ' + "A".repeat(40) + ' "Apple Development: Test (TEAM)"';
  const other = '  2) ' + "B".repeat(40) + ' "Developer ID Application: Test (TEAM)"';
  const all = [apple, other].join("\n");
  expect(selectIdentity("", "0 valid identities found")).toBe("-");
  expect(selectIdentity("", apple)).toBe("A".repeat(40));
  expect(selectIdentity("", other)).toBe("B".repeat(40));
  expect(selectIdentity("", apple.replace("Apple Development", "Developer ID Installer"))).toBe("-");
  expect(() => selectIdentity("", all)).toThrow("多个");
  expect(selectIdentity(" explicitly chosen ", all)).toBe("explicitly chosen");
});
