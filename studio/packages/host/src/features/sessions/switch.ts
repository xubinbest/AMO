import { createHash } from "node:crypto";
import { ENDED_STATUSES, parseSlashCommand, type Id, type ProfileChoices, type Session, type SessionOptions, type SessionSwitchPreview } from "@amo-studio/protocol";
import { Feature, type FeatureHost } from "../../core/feature.js";
import { HostError } from "../../core/shared.js";
import { notPurging } from "../../core/purging.js";
import { fillDefaults, readModelPrefs } from "../../core/model-prefs.js";
import { sessionChannels, saveSessionChannels, SWITCHED } from "../../core/session-channels.js";
import { buildSwitchHistory, withSwitchHistory } from "../../core/switch-history.js";
import { branchCardDue } from "../../core/role.js";
import { newId } from "../../store/store.js";
import type { SendOptions } from "../../runtime/runtime.js";
import { dshPermissionMode } from "../../runtime/choices.js";
import { canParkDshSession } from "../../runtime/dsh/switch.js";
import { DSH_AUTH_KEY } from "../../runtime/dsh/install.js";
import type { SessionInbox } from "./inbox.js";

type Request = { profileId?: unknown; model?: unknown; token?: unknown };
const stale = () => new HostError("conflict", "会话或渠道已变化，请重新预览后再切换");
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** One Studio conversation, one native record per channel. Preview is entirely local to the Host. */
export class SessionSwitches extends Feature<"channels" | "config" | "remote"> {
  constructor(host: FeatureHost<"channels" | "config" | "remote">, private readonly inbox: SessionInbox, private readonly permissionFor: (s: Session, runtime: Exclude<Session["runtime"], "remote">, choices: ProfileChoices, ceiling?: string) => string) {
    super(host);
  }

  private readonly changing = new Set<Id>();
  private readonly firstSend = new Set<Id>();

  private available(id: Id): Session {
    const s = this.requireSession(id);
    if (s.runtime === "remote" || s.writer !== "workbench" || s.kind === "sub" || s.archivedAt) throw new HostError("read_only", "只有在本机工作台中可写的主会话和分支能切换渠道");
    notPurging(this.store, id);
    if (!ENDED_STATUSES.includes(s.status) || this.firstSend.has(id) || this.store.listUnfinishedItems(id).length) throw new HostError("conflict", "请等本轮、待处理问题和后台任务结束后再切换渠道");
    if (s.wake?.loop || s.wake?.limit?.autoContinue) throw new HostError("conflict", "请先停止循环或关闭额度恢复后自动继续");
    if (this.store.ownerSessions(s).some((child) => child.kind === "sub" && child.parentId === id && !ENDED_STATUSES.includes(child.status))) {
      throw new HostError("conflict", "请等后台子任务结束后再切换渠道");
    }
    return s;
  }

  /** A new message or a change of destination after the preview requires fresh consent. */
  private destination(profileId: Id) {
    const p = this.requireProfile(profileId);
    const route = this.options.channels?.destination(profileId);
    if (p.custom && !route) throw new HostError("conflict", "没有找到这个渠道，请重新选择");
    const endpoint = !p.custom ? this.f.channels.endpoint(profileId) : null;
    const sites = route?.sites ?? [];
    const account = p.custom ? undefined : p.runtime === "agy" ? this.options.agy?.accounts.currentId()
      : p.runtime === "claude" && p.provider === "anthropic" ? this.options.claudeAccounts?.currentId()
      : p.runtime === "dsh" ? this.store.getKv(DSH_AUTH_KEY)?.value : undefined;
    const key = hash([p.id, p.runtime, p.provider, p.credentialId, endpoint?.url, account, route?.failover, sites.map((s) => [s.id, s.baseUrl])]);
    return { key, sites };
  }

  private version(s: Session, profileId: Id): string {
    return hash([s, this.store.lastItemSeq(s.id), this.requireProfile(profileId), this.destination(profileId).key]);
  }

  private async plan(id: Id, body: Request) {
    const current = this.available(id);
    if (typeof body.profileId !== "string" || !body.profileId || body.profileId === current.profileId) throw new HostError("bad_request", "请选择其他渠道");
    const profile = this.requireProfile(body.profileId);
    if (profile.runtime === "remote" || profile.hidden || profile.unavailable) throw new HostError("bad_request", "目标渠道不可用，请重新选择");
    const version = this.version(current, profile.id);
    const grant = current.taskId ? this.f.remote.grants.limitDelegation(current.taskId, { profileId: profile.id, elsewhere: false }) : null;
    if (grant?.note) throw new HostError("bad_request", "目标渠道不在此任务允许远程使用的模型里，请重新选择");
    const choices = await this.f.config.choices(profile.id);
    if (body.model !== undefined && (typeof body.model !== "string" || !choices.models.some((m) => m.id === body.model))) throw new HostError("bad_request", "目标渠道没有这个型号，请重新选择");
    const model = typeof body.model === "string" ? body.model : choices.models.find((m) => m.isDefault)?.id ?? choices.models[0]?.id ?? profile.model;
    if (model && profile.selectedModels && !profile.selectedModels.includes(model)) throw new HostError("bad_request", "型号已从目标渠道移除");
    const permission = this.permissionFor(current, profile.runtime, choices, grant?.permission);
    const options: SessionOptions = fillDefaults({
      permission,
      ...(model ? { model } : {}),
      ...(current.options.tools ? { tools: current.options.tools } : {}),
      ...(current.options.mcp ? { mcp: current.options.mcp } : {}),
    }, choices, readModelPrefs(this.store)[profile.id]);
    if (this.version(this.available(id), profile.id) !== version) throw stale();
    const state = sessionChannels(this.store, id);
    const saved = state.parked.find((r) => r.profileId === profile.id && r.runtime === profile.runtime);
    // DSH fixes sandbox permissions at session creation. Do not resume an old, more permissive sandbox.
    const destination = this.destination(profile.id);
    const old = saved && saved.destination === destination.key && (profile.runtime !== "dsh" || dshPermissionMode(options.permission) === dshPermissionMode(saved.permission)) ? saved : undefined;
    const { history, omitted } = buildSwitchHistory(this.store.listItems(id, old?.seen ?? 0));
    const target: Session = { ...current, options, runtime: profile.runtime, profileId: profile.id, runtimeRef: old?.ref ?? null, status: "idle", wake: null };
    const token = hash([version, target, destination.sites, old?.seen, history, omitted]);
    const preview: SessionSwitchPreview = { token, sites: destination.sites, history, omitted, resume: !!old, options };
    return { current, version, target, state, saved, old, preview };
  }

  async preview(id: Id, body: Request): Promise<SessionSwitchPreview> {
    return (await this.plan(id, body)).preview;
  }

  async confirm(id: Id, body: Request): Promise<Session> {
    if (!body.token || typeof body.token !== "string") throw new HostError("bad_request", "请先预览要交接的对话记录");
    const { current, version, target, state, old, saved, preview } = await this.plan(id, body);
    if (body.token !== preview.token) throw stale();
    const router = this.host.runtime;
    return this.wrap(() => router.withSwitch(id, async () => {
      this.changing.add(id);
      let prepared: Session | undefined;
      try {
        if (version !== this.version(this.available(id), target.profileId)) throw stale();
        await router.releaseSwitch(current);
        const ref = await router.prepareSwitch(target);
        prepared = { ...target, runtimeRef: ref };
        if (!ref || version !== this.version(this.available(id), target.profileId)) throw stale();
        return this.store.transaction(() => {
          state.parked = state.parked.filter((r) => r !== saved);
          if (saved && !old) state.retired.push(saved);
          if (current.runtimeRef) {
            const record = { runtime: current.runtime, ref: current.runtimeRef, profileId: current.profileId };
            // An empty CLI thread may not yet exist on disk. It has never seen its preview either.
            const destination = state.pending?.destination ?? (this.profiles.some((p) => p.id === current.profileId) ? this.destination(current.profileId).key : null);
            const empty = state.pending?.fresh ?? (current.kind === "main" && !this.store.findItems(id, "turn", {}, { limit: 1 }).length);
            if (!destination || empty || (current.runtime === "dsh" && !canParkDshSession(this.store, id))) state.retired.push(record);
            else state.parked.push({ ...record, destination, permission: current.options.permission, seen: state.pending?.seen ?? this.store.lastItemSeq(id) });
          }
          state.pending = { history: preview.history, seen: old?.seen ?? 0, fresh: !old, destination: this.destination(target.profileId).key };
          saveSessionChannels(this.store, id, state);
          const session = this.store.updateSession(id, { runtime: target.runtime, runtimeRef: ref, profileId: target.profileId, options: target.options, status: "idle", wake: null });
          router.switched(session);
          branchCardDue(this.host, id);
          this.publish({ type: "session.upserted", session });
          const from = this.profiles.find((p) => p.id === current.profileId)?.label ?? current.profileId;
          const to = this.requireProfile(target.profileId).label;
          this.host.appendItem({ id: newId("i"), sessionId: id, createdAt: new Date().toISOString(), type: "notice", level: "info",
            message: `已从「${from}」切换到「${to}」${target.options.model ? " · " + target.options.model : ""}。${old ? "已恢复该渠道的对话。" : "已新建该渠道的对话。"}${preview.history ? "预览过的记录将随你下一条消息发送。" : ""}`,
            raw: { runtime: target.runtime, method: SWITCHED } });
          return session;
        });
      } catch (error) {
        if (prepared) await router.abortSwitch(prepared).catch(() => undefined);
        throw error;
      } finally {
        this.changing.delete(id);
      }
    })).finally(() => {
      if (!this.waiting(id)) void this.inbox.flush(id).catch(() => undefined);
    });
  }

  waiting(id: Id): boolean {
    return this.changing.has(id) || !!sessionChannels(this.store, id).pending;
  }

  requireNotSending(id: Id): void {
    if (this.firstSend.has(id)) throw new HostError("conflict", "交接记录正在发送，请稍候");
  }

  requireReady(id: Id): void {
    if (this.waiting(id)) throw new HostError("conflict", "切换渠道后，请先在输入框里发一条普通消息");
  }

  requireCurrent(id: Id, seq: number): void {
    if (this.store.findItems(id, "notice", { "raw.method": SWITCHED }, { after: seq, limit: 1 }).length) throw new HostError("conflict", "这条消息属于切换前的渠道，请在当前渠道重新输入");
  }

  /** No queued automation can consume the preview, including after Host restart. Keep it for a failed send. */
  async send<T>(id: Id, text: string, options: SendOptions, send: (input: string) => Promise<T>): Promise<T> {
    const state = sessionChannels(this.store, id);
    if (!state.pending) return send(text);
    if (options.by?.kind !== "person" || parseSlashCommand(text)) this.requireReady(id);
    const s = this.requireSession(id);
    if (state.pending.destination !== this.destination(s.profileId).key) throw new HostError("conflict", "目标渠道或路由已变化，未发送交接记录。请先切回原渠道，再重新选择并预览");
    this.requireNotSending(id);
    this.firstSend.add(id);
    try {
      const result = await send(withSwitchHistory(state.pending.history, text));
      delete state.pending;
      saveSessionChannels(this.store, id, state);
      if (!this.inbox.isPaused(id)) void this.inbox.flush(id, true).catch(() => undefined);
      return result;
    } finally {
      this.firstSend.delete(id);
    }
  }
}
