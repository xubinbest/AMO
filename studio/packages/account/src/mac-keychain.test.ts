import { expect, it } from "vitest";
import { teamKeychain } from "./mac-keychain.js";

it("keeps team tokens out of account.json and binds a Keychain reference to its server and member", async () => {
  const records = new Map<string, string>();
  const run = async (op: string, id: string, data = "") => {
    if (op === "read") {
      if (!records.has(id)) throw new Error("not found");
      return records.get(id)!;
    }
    if (op === "write") records.set(id, data);
    else records.delete(id);
    return "";
  };
  const store = teamKeychain("http://team", "小王", run);
  const ref = await store.protect("secret");
  expect(ref).not.toContain("secret");
  expect(await store.unprotect(ref)).toBe("secret");
  await expect(teamKeychain("http://elsewhere", "小王", run).unprotect(ref)).rejects.toThrow("not found");
  await expect(teamKeychain("http://team", "另一位", run).unprotect(ref)).rejects.toThrow("not found");
  expect(() => store.unprotect("../model-provider/test")).toThrow("记录无效");
  await store.remove(ref);
  expect(records.size).toBe(0);
});

it("fails closed when Keychain access is denied", async () => {
  const store = teamKeychain("http://team", "小王", async () => { throw new Error("denied"); });
  await expect(store.protect("secret")).rejects.toThrow("denied");
});
