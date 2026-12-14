import { describe, expect, it } from "vitest";
import { checkFolder, combineNetwork, networkResult } from "./mac-checks.js";

describe("Mac 系统权限", () => {
  it("仅在系统报告本地网络被拒时提示授权", () => {
    expect(networkResult("denied", "test").title).toBe("本地网络访问被拒绝");
    expect(networkResult("connected", "test").status).toBe("ok");
    for (const code of ["timeout", "unreachable", "refused", "unexpected"]) expect(networkResult(code, "test").status).toBe("warning");
  });

  it("目录不存在时不误报权限不足", async () => {
    expect((await checkFolder(import.meta.filename)).title).toBe("找不到文件夹");
  });
});

it("后台不通时不能用窗口的检测结果显示为连通", () => {
  const ok = networkResult("connected", "test");
  const denied = networkResult("denied", "test");
  expect(combineNetwork(ok, denied).status).toBe("error");
  expect(combineNetwork(denied, ok).status).toBe("warning");
  expect(combineNetwork(ok, null).status).toBe("warning");
  expect(combineNetwork(ok, ok).status).toBe("ok");
});
