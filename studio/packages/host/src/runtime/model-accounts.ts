import type { Store } from "../store/store.js";

export const MODEL_ACCOUNTS_KEY = "settings:isolated-model-accounts";

/** Keep existing Windows logins and thread directories until the user explicitly chooses separate homes. */
export function isolatedModelAccounts(store: Pick<Store, "getKv">, platform = process.platform): boolean {
  return platform === "darwin" || (platform === "win32" && store.getKv(MODEL_ACCOUNTS_KEY)?.value === "1");
}
