import type { Id, RemoteModelChoices, RemoteModelPick } from "@amo-studio/protocol";
import { HostError, optionValue } from "../../core/shared.js";
import type { RemoteContext } from "./grants.js";

/** Only send the two whitelisted values. An effort belongs to an explicit model. */
export function modelPick(raw: { model?: unknown; effort?: unknown }): RemoteModelPick {
  if (raw.model === undefined && raw.effort === undefined) return {};
  const model = optionValue(raw.model, "model");
  const effort = optionValue(raw.effort, "effort");
  if (!model || (raw.effort !== undefined && !effort)) throw new HostError("bad_request", "请重新选择具体型号和思考强度");
  return { model, ...(effort ? { effort } : {}) };
}

/** The caller checks the channel grant. Never forward CLI errors or the rest of ProfileChoices. */
export async function modelChoices(ctx: RemoteContext, profileId: Id): Promise<RemoteModelChoices> {
  let choices;
  try {
    choices = await ctx.host.config.choices(profileId);
  } catch {
    throw new HostError("runtime_error", "执行设备暂时读不到该渠道的型号，请重试或使用设备默认值");
  }
  const profile = ctx.host.profiles.find((p) => p.id === profileId);
  if (!profile || profile.unavailable) throw new HostError("bad_request", "这个渠道已经不可用，请重新选择");
  const selected = profile.selectedModels;
  return choices.models.filter((m) => !selected || selected.includes(m.id)).map(({ id, label, efforts, isDefault, defaultEffort }) => ({
    id, label, efforts, ...(isDefault ? { isDefault } : {}), ...(defaultEffort && efforts.includes(defaultEffort) ? { defaultEffort } : {}),
  }));
}

export async function checkedModel(ctx: RemoteContext, profileId: Id, raw: { model?: unknown; effort?: unknown }): Promise<RemoteModelPick> {
  const pick = modelPick(raw);
  if (!pick.model) return {};
  const model = (await modelChoices(ctx, profileId)).find((m) => m.id === pick.model);
  if (!model) throw new HostError("bad_request", "该型号已不可用，请刷新型号列表后重新选择");
  if (pick.effort && !model.efforts.includes(pick.effort)) throw new HostError("bad_request", "该型号不支持所选思考强度，请重新选择");
  return pick;
}
