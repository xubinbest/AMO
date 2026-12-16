import type { ModelProfile, NewSessionInput, Task } from "@amo-studio/protocol";
import type { HostLink } from "../host/client.js";
import { Modal } from "../lib/Modal.js";
import { useAttachments, type ComposerAttachments } from "../attach/useAttachments.js";
import { attachmentUrl } from "../lib/attachments.js";
import { withFileRefs } from "../attach/refs.js";
import { SessionSetupFields, useSessionSetup, type NewSessionRemote } from "../sessionpick/SessionSetup.js";

export type { NewSessionRemote };

// 新会话 (2026-11-17, the user: 统一迭代一下 task 下 session 的新会话，也用弹窗的形式吧，不在左侧了，然后创建时允许编辑名称，像常规新任务
// 一样选择模型、各种内容以及 mcp 选项。控制端 task 内开 session 也做成这样): a dialog instead of the form in the session list.
// Its name, an optional first message, and the session's setup as the new-task page has it — the model (tiles and the
// drawer), effort, Fast, permissions, 预设, MCP. A remote task's copy uses the same dialog: the models and MCP are those the
// computer it runs on offers (its 远程设置), its effort and permissions are that computer's; only where the choices come
// from and where the session goes differ.
// 2026-11-26 (plans/cowork.md「通用的选会话 / 新建会话窗口」): the fields are sessionpick/SessionSetup.tsx, shared with the
// 协作 dialogs; this one is the task page's version — no 「建在哪」, the session goes into this task.

export type FirstMessageDraft = ComposerAttachments & { text: string };

export function NewSessionDialog({ link, task, profiles, remote, busy, onClose, onStart }: { link: HostLink; task: Task; profiles: readonly ModelProfile[]; remote?: NewSessionRemote; busy: boolean; onClose(): void; onStart(input: NewSessionInput, draft?: FirstMessageDraft): void }) {
  const setup = useSessionSetup({ link, profiles, remote, scope: { task: task.id } });
  const attach = useAttachments(link);
  const model = setup.state.model;
  const unsupported = attach.images.length > 0 && model?.acceptsImages === false;
  const ready = setup.ready && !busy && !attach.uploading && !attach.failed && !unsupported;

  function submit() {
    if (!ready) return;
    const input = setup.input();
    if (!remote && !attach.empty) {
      const refs = attach.files.map(attach.refOf);
      if (refs.length) input.text = withFileRefs(input.text ?? "", refs);
      if (attach.images.length) {
        // The dialog revokes its blob URLs on close. The composer can use the already uploaded images.
        const images = attach.images.flatMap((i) => i.id ? [{ ...i, id: i.id, preview: attachmentUrl(link, i.id) }] : []);
        input.attachments = images.map((i) => i.id);
        return onStart(input, { text: setup.text, images, files: attach.files, refs });
      }
    }
    onStart(input);
  }

  return (
    <Modal className="new-session-dialog" labelledBy="new-session-title" testId="new-session-dialog" busy={busy} onClose={onClose}>
      <div className="fork-head">
        <span className="modal-title" id="new-session-title">
          新会话
        </span>
        <span className="fork-from">{remote ? `在 ${remote.name} 上的「${task.title}」里` : `在「${task.title}」里`}</span>
      </div>
      <SessionSetupFields setup={setup} link={link} profiles={profiles} busy={busy} onSubmit={submit} {...(!remote ? { attach } : {})} />
      {unsupported && <span className="form-error" role="alert">「{model.label}」不支持图片，请换一个能看图的型号或移除图片。</span>}
      <div className="fork-actions">
        <span className="settings-hint">{remote ? `会话在 ${remote.name} 上跑，用那边的模型账号` : "同一任务里的会话共用任务的项目文件夹"}</span>
        <span className="spacer" />
        <button type="button" className="btn-ghost" disabled={busy} onClick={onClose}>
          取消
        </button>
        <button type="button" className="btn-primary" disabled={!ready} onClick={submit} data-testid={remote ? "remote-start" : "new-session-start"}>
          {remote ? `在 ${remote.name} 上开始新会话` : "开始新会话"}
        </button>
      </div>
    </Modal>
  );
}
