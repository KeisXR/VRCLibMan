import { SWITCH_OFF_NOTE, switchOffText, type ProjectSyncSwitchOff } from "../../projectSyncProjects";

/**
 * オフにしようとして、このPCに未送信の変更があったときの問い（同期エンジンの画面の「同期をオフにする」）。
 * 「やめる」はオンのまま。競合で止まっている間は送れないので「送信してから止める」は押せない。
 */
export function ProjectSyncSwitchOffPanel({
  result,
  name,
  busyText,
  onPush,
  onKeep,
  onCancel,
}: {
  result: ProjectSyncSwitchOff;
  name: string;
  busyText: string;
  onPush: () => void;
  onKeep: () => void;
  onCancel: () => void;
}) {
  const busy = Boolean(busyText);
  const lines = [switchOffText(result)];
  if (result.conflict) lines.push("競合で一時停止中のため、送信はできません。退避ブランチと競合の情報は残ります。");
  return (
    <section className="import-subpanel project-sync-panel" id="project-sync-switch-off" aria-labelledby="project-sync-switch-off-title" aria-busy={busy || undefined}>
      <h3 id="project-sync-switch-off-title">{`同期をオフにする：${name}`}</h3>
      {lines.filter(Boolean).map((line) => <p key={line} className="note-strong" id="project-sync-switch-off-text">{line}</p>)}
      <p className="meta">{SWITCH_OFF_NOTE}</p>
      <p className="note-strong" role="status" aria-live="polite">{busyText}</p>
      <div className="row-actions">
        <button className="button primary" type="button" id="project-sync-switch-off-push" disabled={busy || result.conflict} onClick={onPush}>
          送信してから止める（推奨）
        </button>
        <button className="button secondary" type="button" id="project-sync-switch-off-keep" disabled={busy} onClick={onKeep}>
          未送信のまま止める
        </button>
        <button className="button secondary" type="button" id="project-sync-switch-off-cancel" disabled={busy} onClick={onCancel}>
          やめる
        </button>
      </div>
    </section>
  );
}
