import {
  ATTENTION_STATES,
  CRASH_TEXT,
  NO_LAUNCH,
  pausedText,
  stateLabel,
  type ProjectSyncLiveStatus,
  type ProjectSyncRow,
} from "../../projectSyncProjects";

export interface ProjectSyncRowActions {
  onSwitch: (row: ProjectSyncRow, on: boolean) => void;
  onOnboard: (row: ProjectSyncRow, inPlace: boolean) => void;
  onAbandon: (row: ProjectSyncRow) => void;
  onRelocate: (row: ProjectSyncRow) => void;
  onRemove: (row: ProjectSyncRow) => void;
  onOpenFolder: (row: ProjectSyncRow) => void;
  onLaunch: (row: ProjectSyncRow) => void;
  onConflict: (row: ProjectSyncRow) => void;
  onRecover: (row: ProjectSyncRow) => void;
  onHistory: (row: ProjectSyncRow) => void;
}

/**
 * 一覧の 1 行。スイッチ・取り込み・移動・外す・フォルダを開く・同期してから Unity を開く・
 * 競合を解決する・復帰の操作を選ぶ・履歴（過去の状態に戻す）。
 * 何をできるかはエンジンの行（`switch_enabled` / `can_disable` / `onboard` / `can_relocate` / `can_remove`）に従う。
 */
export function ProjectSyncRowItem({
  row,
  status,
  index,
  busy,
  busyText,
  focused,
  actions,
}: {
  row: ProjectSyncRow;
  status: ProjectSyncLiveStatus | undefined;
  index: number;
  /** ほかの操作が動いている間は、どの行の操作も押せない。 */
  busy: boolean;
  /** この行で動いている操作の説明。 */
  busyText: string | null;
  focused: boolean;
  actions: ProjectSyncRowActions;
}) {
  const state = status?.state ?? "";
  const attention = ATTENTION_STATES.has(state);
  const showSwitch = row.switch_enabled || row.can_disable || row.enabled;
  const switchLocked = busy || (row.enabled ? !row.can_disable : !row.switch_enabled);
  const paused = pausedText(state);
  const canLaunch = Boolean(status) && !NO_LAUNCH.has(state);
  const titleId = `project-sync-row-${index}-name`;

  return (
    <li
      className={focused ? "project-sync-row is-focused" : "project-sync-row"}
      id={`project-sync-row-${index}`}
      data-path={row.path}
      aria-labelledby={titleId}
      aria-current={focused ? "true" : undefined}
      tabIndex={focused ? -1 : undefined}
    >
      <div className="project-sync-row-head">
        <div className="project-sync-row-title">
          <strong id={titleId}>{row.name}</strong>
          {row.list_label && <span className="badge">{row.list_label}</span>}
          {status && (
            <span className={attention ? "badge attention project-sync-state" : "badge project-sync-state"} data-state={state}>
              {stateLabel(state)}
            </span>
          )}
        </div>
        {showSwitch && (
          <label className="switch-label">
            <input
              className="project-sync-switch"
              type="checkbox"
              role="switch"
              aria-label={`${row.name} の同期`}
              checked={row.enabled}
              disabled={switchLocked}
              onChange={(event) => actions.onSwitch(row, event.target.checked)}
            />
          </label>
        )}
      </div>
      <p className="meta project-sync-path">
        {row.source_label && <span>{row.source_label}　</span>}
        <span>{row.path}</span>
      </p>
      {row.switch_reason && <p className="meta">{row.switch_reason}</p>}
      {status?.message && <p className="note-strong project-sync-status-text">{status.message}</p>}
      {status?.unity_process_check === "unavailable" && <p className="meta">プロセス確認は使えません（lockfile で判定中）</p>}
      {paused && <p className="note-strong project-sync-paused-text">{paused}</p>}
      {state === "unity-crash-suspected" && <p className="note-strong">{CRASH_TEXT}</p>}
      {!row.enabled && row.unpushed > 0 && (
        <p className="meta">このPCに未送信の変更が {row.unpushed} 件残っています（オフにしたときの記録）。</p>
      )}
      {busyText && <p className="note-strong project-sync-row-busy" role="status">{busyText}</p>}
      <div className="row-actions">
        {row.onboard === "onboard" && (
          <button className="button primary" type="button" data-action="onboard" disabled={busy} onClick={() => actions.onOnboard(row, false)}>
            取り込む…
          </button>
        )}
        {row.onboard === "copy" && row.in_place && (
          <button className="button primary" type="button" data-action="in-place" disabled={busy} onClick={() => actions.onOnboard(row, true)}>
            この場所で同期を始める…
          </button>
        )}
        {row.onboard === "copy" && (
          <button className={row.in_place ? "button secondary" : "button primary"} type="button" data-action="copy" disabled={busy} onClick={() => actions.onOnboard(row, false)}>
            コピーを作って取り込む…
          </button>
        )}
        {row.onboard === "retry" && (
          <>
            <button className="button primary" type="button" data-action="retry" disabled={busy} onClick={() => actions.onOnboard(row, false)}>
              続きから取り込む…
            </button>
            <button className="button secondary" type="button" data-action="abandon" disabled={busy} onClick={() => actions.onAbandon(row)}>
              取り込みをやめる
            </button>
          </>
        )}
        {state === "paused-conflict" && (
          <button className="button primary" type="button" data-action="conflict" disabled={busy} onClick={() => actions.onConflict(row)}>
            競合を解決する…
          </button>
        )}
        {state === "paused-open-unsynced" && (
          <button className="button primary" type="button" data-action="recover" disabled={busy} onClick={() => actions.onRecover(row)}>
            復帰の操作を選ぶ…
          </button>
        )}
        {canLaunch && (
          <button className="button secondary" type="button" data-action="launch" disabled={busy} onClick={() => actions.onLaunch(row)}>
            同期してから Unity を開く
          </button>
        )}
        {status && row.folder_exists && (
          <button className="button secondary" type="button" data-action="history" disabled={busy} onClick={() => actions.onHistory(row)}>
            履歴・過去に戻す…
          </button>
        )}
        {row.folder_exists && (
          <button className="button secondary" type="button" data-action="open" disabled={busy} onClick={() => actions.onOpenFolder(row)}>
            フォルダを開く
          </button>
        )}
        {row.can_relocate && (
          <button className="button secondary" type="button" data-action="relocate" disabled={busy} onClick={() => actions.onRelocate(row)}>
            新しい場所を指定…
          </button>
        )}
        {row.can_remove && (
          <button className="button secondary" type="button" data-action="remove" disabled={busy} onClick={() => actions.onRemove(row)}>
            設定から外す
          </button>
        )}
      </div>
    </li>
  );
}
