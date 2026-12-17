import type { AgyStatus, HostErrorCode, Id } from "@amo-studio/protocol";
import { agyCandidates } from "@amo-studio/locate";
import { AGY_CHECK_KEY, AGY_MODELS_KEY, AGY_PATH_KEY, AGY_TIER_KEY, readAgyCheck, readAgyModels, readAgyTier, resetAgyCheck, resolveAgy, windowsAgyPath } from "../../runtime/agy/install.js";
import { agyOffered } from "../../runtime/agy/agy-runtime.js";
import { accountKey, AGY_DEFAULT_ACCOUNT } from "../../runtime/agy/accounts.js";
import { HostError } from "../../core/shared.js";
import { Feature } from "../../core/feature.js";

/**
 * 设置 → 模型 → Antigravity (2026-11-24, plans/agy.md): which agy Gemini sessions run on, its accounts and their
 * sign-ins (Gemini 多账号 2026-12-01: 添加 / 登录 / 重新登录 / 登出 / 删除 / 切换 / 检查), and the models besides Gemini
 * the person turned on (off by default). The accounts live in runtime/agy/accounts.ts, shared with the runtime.
 */
export class AgyFeature extends Feature {
  private watching = false;

  /** Account changes (a sign-in's progress, what a session learnt of one) reach 设置 and the pickers. */
  watch(): void {
    if (this.watching || !this.options.agy) return;
    this.watching = true;
    this.options.agy.accounts.onChange(() => this.profilesChanged());
  }

  status(): AgyStatus {
    const runtime = this.options.agy;
    const env = runtime?.baseEnv() ?? process.env;
    const test = runtime?.testAgent();
    const resolved = test ? { path: test.args.at(-1) ?? test.command, version: "test" } : resolveAgy(env);
    const first = test ? undefined : env.AMO_STUDIO_AGY?.trim() || agyCandidates(env)[0];
    const current = runtime?.accounts.currentId() ?? AGY_DEFAULT_ACCOUNT;
    const chosen = this.store.getKv(AGY_PATH_KEY)?.value;
    const cli: NonNullable<AgyStatus["officialCli"]> = { source: runtime?.environmentPath() ? "environment" : chosen ? "chosen" : "automatic", path: env.AMO_STUDIO_AGY?.trim() || null };
    return {
      ...(runtime?.accounts.cliOnly ? { officialCli: cli } : runtime && (process.platform === "win32" || test) ? { windowsCli: cli } : {}),
      exe: "error" in resolved ? (first ? { path: first, version: null } : null) : { path: resolved.path, version: resolved.version },
      unavailable: "error" in resolved ? resolved.error : null,
      check: readAgyCheck(this.store, accountKey(AGY_CHECK_KEY, current)),
      accounts: runtime?.accountList() ?? [],
      current,
      switchBlocked: null,
      extraModels: readAgyModels(this.store),
      offered: agyOffered(runtime?.offered() ?? null),
      tier: readAgyTier(this.store, accountKey(AGY_TIER_KEY, current)),
    };
  }

  /** `extraModels`: ids of agy's models besides Gemini to offer in the pickers. */
  update(body: { extraModels?: unknown; cliPath?: unknown; detect?: unknown }): AgyStatus {
    if (body.cliPath !== undefined || body.detect === true) {
      const runtime = this.agyRuntime();
      if (body.extraModels !== undefined) throw new HostError("bad_request", "请分别修改程序路径和型号。");
      if (!runtime.accounts.cliOnly && process.platform !== "win32" && !runtime.testAgent()) throw new HostError("bad_request", "此系统不支持选择 agy 程序。");
      resetAgyCheck();
      if (body.cliPath !== undefined) {
        if (runtime.environmentPath()) throw new HostError("conflict", "已由 AMO_STUDIO_AGY 指定程序，请先取消该环境变量。");
        if (runtime.cliBusy()) throw new HostError("conflict", "请等 Antigravity 登录、检查或会话结束后再更换程序。");
        if (body.cliPath !== null) {
          if (typeof body.cliPath !== "string" || body.cliPath.length > 4096 || /[\x00-\x1f]/.test(body.cliPath) || !(runtime.accounts.cliOnly ? body.cliPath.startsWith("/") : windowsAgyPath(body.cliPath))) {
            throw new HostError("bad_request", runtime.accounts.cliOnly ? "请选择 agy 程序的绝对路径。" : "请选择本机 agy.exe 的绝对路径，不要填命令或参数。");
          }
          const result = resolveAgy({ ...runtime.baseEnv(), AMO_STUDIO_AGY: body.cliPath });
          if ("error" in result) throw new HostError("bad_request", result.error);
        }
        if (body.cliPath === null) this.store.deleteKv(AGY_PATH_KEY);
        else this.store.setKv(AGY_PATH_KEY, body.cliPath);
        runtime.resetCliState();
      }
      this.profilesChanged();
    }
    if (body.extraModels !== undefined) {
      if (!Array.isArray(body.extraModels) || body.extraModels.some((x) => typeof x !== "string" || x.length > 200) || body.extraModels.length > 50) {
        throw new HostError("bad_request", "extraModels must be a list of model ids");
      }
      const runtime = this.agyRuntime();
      if (runtime.accounts.cliOnly) {
        const allowed = new Set(agyOffered(runtime.offered()).map((m) => m.id));
        if (body.extraModels.some((m) => !allowed.has(m))) throw new HostError("bad_request", "只能选择官方 CLI 返回的模型，请重新检查。");
      }
      this.store.setKv(AGY_MODELS_KEY, JSON.stringify([...new Set(body.extraModels as string[])]));
      this.profilesChanged();
    }
    return this.status();
  }

  async check(id?: Id): Promise<AgyStatus> {
    const runtime = this.agyRuntime();
    if (id && !runtime.accounts.has(id)) throw new HostError("not_found", "找不到账号");
    if (runtime.accounts.cliOnly) {
      const current = runtime.accounts.currentId();
      if (runtime.accounts.busyOf(current)?.state === "running") throw new HostError("conflict", "请先完成 Google 登录。");
      if (runtime.accounts.busyOf(current)) runtime.accounts.setBusy(current, null);
    }
    await runtime.check(id ?? runtime.accounts.currentId());
    this.profilesChanged();
    return this.status();
  }

  /**
   * 「登录」/「重新登录」 (`fresh`): a browser window waits for the person, so it answers at once with the account's login
   * `running` and goes on; a 「检查」 follows a sign-in that went through (runtime.login). The only thing in Studio that
   * opens a browser for agy (the user 12-01).
   */
  login(id?: Id, fresh = false): AgyStatus {
    const runtime = this.agyRuntime();
    if (runtime.accounts.cliOnly && fresh) throw new HostError("bad_request", "请在 Google 官方 CLI 中切换账号");
    const account = id ?? runtime.accounts.currentId();
    if (!runtime.accounts.has(account)) throw new HostError("not_found", `没有这个 Gemini 账号：${account}`);
    if (runtime.accounts.busyOf(account)?.state === "running") return this.status();
    if (runtime.accounts.cliOnly && runtime.cliBusy()) throw new HostError("conflict", "请等 Antigravity 检查或会话结束后再登录。");
    const inUse = fresh ? runtime.inUse(account, "重新登录") : null;
    if (inUse) throw new HostError("conflict", inUse);
    const now = () => new Date().toISOString();
    runtime.accounts.setBusy(account, { state: "running", at: now(), message: "在浏览器里登录 Google 账号（最多等 5 分钟）" });
    void runtime
      .login(account, fresh)
      .then(() => runtime.accounts.setBusy(account, null))
      .catch((err: unknown) => runtime.accounts.setBusy(account, { state: "failed", at: now(), message: `没有登录成功：${err instanceof Error ? err.message : String(err)}` }));
    return this.status();
  }

  async logout(id: Id): Promise<AgyStatus> {
    const runtime = this.agyRuntime();
    if (runtime.accounts.cliOnly) throw new HostError("bad_request", "请在终端使用 agy logout 管理官方登录");
    await this.asHost(() => runtime.logout(id));
    runtime.accounts.setBusy(id, null);
    return this.status();
  }

  /** 添加账号: its folder, then its sign-in (`signIn: false`: tests only, AMO_STUDIO_TEST=1). */
  add(label: unknown, signIn?: unknown): AgyStatus {
    const runtime = this.agyRuntime();
    if (runtime.accounts.cliOnly) throw new HostError("bad_request", "macOS 仅使用 Google 官方 CLI 的当前账号");
    const id = runtime.addAccount(typeof label === "string" ? label : "");
    if (!(signIn === false && process.env.AMO_STUDIO_TEST === "1")) this.login(id);
    return this.status();
  }

  rename(id: Id, label: unknown): AgyStatus {
    if (typeof label !== "string") throw new HostError("bad_request", "label is required");
    const runtime = this.agyRuntime();
    try {
      runtime.accounts.rename(id, label);
    } catch (err) {
      throw asHostError(err);
    }
    return this.status();
  }

  async switchTo(id: unknown): Promise<AgyStatus> {
    if (typeof id !== "string" || !id) throw new HostError("bad_request", "id is required");
    const runtime = this.agyRuntime();
    await this.asHost(() => runtime.switchAccount(id));
    this.profilesChanged();
    return this.status();
  }

  async remove(id: Id): Promise<AgyStatus> {
    const runtime = this.agyRuntime();
    await this.asHost(() => runtime.removeAccount(id));
    return this.status();
  }

  private agyRuntime() {
    const runtime = this.options.agy;
    if (!runtime) throw new HostError("read_only", "这个 Host 没有 Antigravity 运行时");
    return runtime;
  }

  private async asHost(fn: () => Promise<unknown>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      throw asHostError(err);
    }
  }

  private profilesChanged(): void {
    this.options.channels?.refresh();
    this.publish({ type: "profiles.updated", profiles: this.host.allProfiles() });
  }
}

function asHostError(err: unknown): HostError {
  if (err instanceof HostError) return err;
  const e = err as { code?: string; message?: string };
  const code: HostErrorCode = e.code === "bad_request" || e.code === "not_found" || e.code === "conflict" ? e.code : "runtime_error";
  return new HostError(code, e.message ?? String(err));
}
