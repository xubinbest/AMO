import { homedir } from "node:os";
import { join } from "node:path";
import { sessionKeepsBusy, type ChannelBalance, type ChannelInput, type ClaudeCodeStatus, type ModelChannel, type ModelProfile, type ProfileEndpoint } from "@amo-studio/protocol";
import { askBalance } from "../../runtime/balance.js";
import { claudeCodeStatus } from "../../runtime/claude/executable.js";
import { ChannelError, balanceConfig, validateDshBalance, validateModelUrl, type ChannelRegistry } from "../../runtime/channels.js";
import { importSwitch, previewSwitch, switchModelSource } from "../../runtime/cc-switch.js";
import { CredentialError } from "../../runtime/credentials.js";
import { listSiteModels, type ModelSource } from "../../runtime/site-models.js";
import { ANTHROPIC_DEFAULT_URL, CHATGPT_DEFAULT_URL, claudeEndpoint, codexEndpoint } from "../../runtime/endpoints.js";
import { localClaudeHome } from "../../runtime/claude/claude-login.js";
import { HostError } from "../../core/shared.js";
import { Feature } from "../../core/feature.js";

/**
 * 设置 → 模型 (2026-10-15): the person's own channels (a third-party Claude or Codex endpoint), hiding any channel from
 * the model pickers, and asking a channel's site for its balance. Changes go out as `profiles.updated`.
 */
export class ChannelsFeature extends Feature {
  private readonly balances = new Map<string, { at: number; value: ChannelBalance; template?: string }>();
  /** null while a session is busy. Don't poll the whole session table during a long turn. */
  private readonly pending = new Map<string, NodeJS.Timeout | null>();

  watch(): void {
    this.host.on("event", (e) => {
      if (e.type === "session.upserted" && this.pending.get(e.session.profileId) === null && !sessionKeepsBusy(e.session)) this.retry(e.session.profileId);
    });
  }

  stop(): void {
    for (const timer of this.pending.values()) if (timer) clearTimeout(timer);
    this.pending.clear();
  }

  private retry(id: string): void {
    // Let any queued turn start before rechecking the other sessions and in-flight RPCs.
    this.pending.set(id, setTimeout(() => {
      void this.restart(id).then((done) => { if (done) this.changed(); }).catch((err) => this.log(`Codex refresh ${id}: ${String(err)}`));
    }, 500).unref());
  }

  private async restart(id: string): Promise<boolean> {
    const timer = this.pending.get(id);
    if (timer) clearTimeout(timer);
    this.pending.delete(id);
    if (!this.options.restartProfileServer) return true;
    if (this.store.listSessions().some((s) => s.profileId === id && sessionKeepsBusy(s))) {
      this.pending.set(id, null);
      return false;
    }
    if (await this.options.restartProfileServer(id)) return true;
    this.retry(id);
    return false;
  }

  private get registry(): ChannelRegistry {
    const r = this.options.channels;
    if (!r) throw new HostError("read_only", "这个 Host 没有渠道设置");
    return r;
  }

  private run<T>(fn: () => T): T {
    try {
      return fn();
    } catch (err) {
      if (err instanceof ChannelError) throw new HostError(err.code, err.message);
      if (err instanceof CredentialError) throw new HostError(err.kind === "too_long" ? "bad_request" : "internal", err.message, err.detail);
      throw err;
    }
  }

  private changed(): void {
    this.publish({ type: "profiles.updated", profiles: this.host.allProfiles() });
  }

  list(): ModelChannel[] {
    return this.registry.list();
  }

  routeStatus(id: string) {
    return this.run(() => this.registry.routeStatus(id));
  }

  private get switchFile(): string {
    if (!this.options.switchFile) throw new HostError("read_only", "此 Host 不支持从 CC Switch 导入");
    return this.options.switchFile;
  }

  previewSwitch() {
    return this.run(() => previewSwitch(this.switchFile, this.registry));
  }

  importSwitch(ids: unknown, models?: unknown) {
    const result = this.run(() => importSwitch(this.switchFile, this.registry, ids, models));
    if (result.added.length) this.changed();
    return result;
  }

  async chatGpt(action: unknown) {
    if (!this.options.chatGpt) throw new HostError("read_only", "此 Host 不支持独立的 ChatGPT 登录");
    if (action !== "login" && action !== "check") throw new HostError("bad_request", "请选择登录或检查");
    try {
      return await this.options.chatGpt(action);
    } catch {
      throw new HostError("bad_request", "无法连接 Studio 的 Codex，请确认已安装支持 app-server 的 Codex 后重试。");
    }
  }

  /** The Claude Code the Claude channels run on (none in the portable build until the person installs it). */
  claudeCode(): Promise<ClaudeCodeStatus> {
    return claudeCodeStatus();
  }

  /** Looks for Claude Code again: the channels on it become available, or unavailable, at once. */
  async checkClaudeCode(): Promise<ClaudeCodeStatus> {
    this.options.channels?.refresh();
    this.changed();
    return claudeCodeStatus();
  }

  create(input: ChannelInput): ModelChannel {
    const channel = this.run(() => this.registry.create(input));
    this.changed();
    return channel;
  }

  async update(id: string, input: ChannelInput): Promise<ModelChannel & { note?: string }> {
    const { channel, routingChanged, routesToRestart } = this.run(() => this.registry.update(id, input));
    this.balances.delete(id);
    const restart = routingChanged && channel.kind === "codex" ? [id, ...routesToRestart] : routesToRestart;
    let deferred = false;
    for (const profileId of restart) {
      if (!(await this.restart(profileId).catch(() => false))) deferred = true;
    }
    this.changed();
    if (deferred) return { ...channel, note: "受影响的 Codex 渠道或路由组正在使用，新的配置会在空闲后生效" };
    return channel;
  }

  remove(id: string): { ok: true } {
    const used = this.store.listSessions().filter((s) => s.profileId === id).length;
    if (used) throw new HostError("conflict", `有 ${used} 个会话用这个渠道，不能删除；可以勾选「在模型选择里隐藏」`);
    this.run(() => this.registry.remove(id));
    this.balances.delete(id);
    this.changed();
    return { ok: true };
  }

  setHidden(profileId: string, hidden: unknown): ModelProfile[] {
    if (typeof hidden !== "boolean") throw new HostError("bad_request", "hidden must be true or false");
    this.run(() => this.registry.setHidden(profileId, hidden));
    this.changed();
    return [...this.profiles];
  }

  /** The profile's balance, asked again at most once a minute unless `refresh`. */
  async balance(profileId: string, refresh: boolean): Promise<ChannelBalance> {
    this.requireProfile(profileId);
    const ask = this.registry.balanceOf(profileId);
    if (!ask) throw new HostError("not_found", "这个渠道没有设置余额查询");
    const cached = this.balances.get(profileId);
    // Asked the other way a moment ago (the built-in DeepSeek's sign-in just changed, 2026-11-09): ask again.
    if (cached && cached.template === ask.config.template && Date.now() - cached.at < (refresh ? 5_000 : 60_000)) return cached.value;
    const value = await askBalance({ profileId, ...ask });
    this.balances.set(profileId, { at: Date.now(), value, template: ask.config.template });
    return value;
  }

  /** 远程额度 (2026-11-06): the profile's last balance answer that worked, without asking the site; null when none. */
  cachedBalance(profileId: string): ChannelBalance | null {
    const v = this.balances.get(profileId)?.value;
    return v?.ok ? v : null;
  }

  /**
   * 问题 #14: where Claude 订阅 (the person's Claude Code) and GPT (their Codex) send requests, read from their setup
   * each time it is asked; null for every other profile (Studio sets their address itself and the page shows it).
   */
  endpoint(profileId: string): ProfileEndpoint | null {
    const p = this.requireProfile(profileId);
    if (p.custom) return null;
    if (this.options.chatGpt && (p.id === "claude-subscription" || p.id === "codex-default")) {
      return { url: p.runtime === "codex" ? CHATGPT_DEFAULT_URL : ANTHROPIC_DEFAULT_URL, from: "Studio 独立的官方账号", model: null, modelFrom: null, note: "不跟随 CC Switch 或终端里的第三方配置。", readAt: new Date().toISOString() };
    }
    if (p.runtime === "claude" && p.provider === "anthropic") return claudeEndpoint(this.options.localClaudeHome ?? localClaudeHome());
    if (p.runtime === "codex" && !p.provider) return codexEndpoint(this.options.codexHome ?? (process.env.CODEX_HOME?.trim() || join(homedir(), ".codex")));
    return null;
  }

  /** The 添加/编辑 dialog's 测试: a query with what is typed, filling in what `id` has stored. */
  async testBalance(input: Record<string, unknown>): Promise<ChannelBalance> {
    const id = typeof input.id === "string" && input.id ? input.id : undefined;
    const stored = id ? this.run(() => this.registry.get(id)) : null;
    const config = this.run(() => balanceConfig(input.balance));
    if (!config) throw new HostError("bad_request", "先选一个余额查询方式");
    const baseUrl = typeof input.baseUrl === "string" && input.baseUrl.trim() ? input.baseUrl.trim() : (stored?.baseUrl ?? "");
    if (process.platform === "darwin" && (stored?.kind ?? input.kind) === "dsh") {
      this.run(() => {
        validateModelUrl(baseUrl, "dsh");
        validateDshBalance(baseUrl, config);
      });
      if (input.keyFrom) throw new HostError("bad_request", "请为 DeepSeek 渠道单独填写 Key");
      if (stored && baseUrl.replace(/\/+$/, "") !== stored.baseUrl) throw new HostError("bad_request", "网址已更改，请先保存渠道再测试余额");
    }
    const secrets = this.run(() =>
      this.registry.draftSecrets(id, {
        ...(typeof input.key === "string" ? { key: input.key } : {}),
        ...(typeof input.keyFrom === "string" ? { keyFrom: input.keyFrom } : {}),
        ...(typeof input.accessToken === "string" ? { accessToken: input.accessToken } : {}),
      }),
    );
    return askBalance({ profileId: id ?? "draft", baseUrl, config, ...secrets });
  }

  switchModels(id: unknown) {
    return this.discover(this.run(() => switchModelSource(this.switchFile, this.registry, id)));
  }

  /** Reuse saved credentials only for the saved route. Changed addresses require a fresh key. */
  async siteModels(input: Record<string, unknown>): Promise<{ models: string[] }> {
    const id = typeof input.id === "string" && input.id ? input.id : undefined;
    const stored = id ? this.run(() => this.registry.modelSource(id)) : null;
    const baseUrl = typeof input.baseUrl === "string" && input.baseUrl.trim() ? input.baseUrl.trim().replace(/\/+$/, "") : (stored?.baseUrl ?? "");
    if (!baseUrl) throw new HostError("bad_request", "先填网址");
    const key = typeof input.key === "string" ? input.key.trim() : "";
    if (stored && !key) {
      if (baseUrl !== stored.baseUrl) throw new HostError("bad_request", "网址已更改，请重新填写 Key 再获取模型");
      if (stored.kind === "claude" && (input.claudeAuth === "bearer" || input.claudeAuth === "x-api-key")) stored.claudeAuth = input.claudeAuth;
      return this.discover(stored);
    }
    const kind = stored?.kind ?? (input.kind === "codex" || input.kind === "claude" ? input.kind : "dsh");
    return this.discover({ baseUrl, key, kind, claudeAuth: input.claudeAuth === "x-api-key" ? "x-api-key" : "bearer" });
  }

  private async discover(source: ModelSource): Promise<{ models: string[] }> {
    try {
      return { models: await listSiteModels(source) };
    } catch (err) {
      throw new HostError("bad_request", err instanceof ChannelError ? err.message : "无法获取上游模型，请稍后再试");
    }
  }
}
