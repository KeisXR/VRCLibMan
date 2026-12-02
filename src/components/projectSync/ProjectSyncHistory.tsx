import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../api";
import { confirmAction } from "../../confirm";
import {
  HISTORY_NOTES,
  HISTORY_PAGE,
  RESTORING,
  countsLine,
  historyFiles,
  historyLine,
  historyMarks,
  rangeLines,
  relativePathProblem,
  restoreBlockedText,
  restoreConfirmText,
  restoreResultText,
  targetLine,
  typedPaths,
  type ProjectSyncHistory as HistoryPage,
  type ProjectSyncHistoryEntry,
  type ProjectSyncRestorePlan,
} from "../../projectSyncResolve";
import { errorText } from "../../ui";
import type { ProjectSyncResolveDeps } from "./ProjectSyncConflict";

/** 変わるファイルの一覧に出す数。残りは件数だけ出す（CLI は 40 件）。 */
const SHOWN_CHANGES = 300;

interface Viewed {
  /** 確かめた時点（履歴の id）と範囲。戻すときは、これと同じものだけを送る。 */
  target: string;
  paths: string[];
  plan: ProjectSyncRestorePlan;
}

/**
 * 履歴と、過去の状態に戻す（エンジンの `history` / `restore_view` / `restore_apply`。エンジンに画面は無く、
 * 言い方は CLI の `sync history` / `show` / `restore` に合わせた）。
 *
 * 戻す操作はプロジェクトのファイルを書き換えるので、次を守る。
 * - 戻すのは、いま画面に出ている確認（`restore_view`）と同じ時点・同じ範囲だけ。選び直したら確かめ直す。
 * - 確認のダイアログに、プロジェクト・時点・増える / 減る / 変わる件数を出す。
 * - 動いている間は、どの行の操作も押せない。結果はエンジンの文のまま出す。
 * - 行の状態から、エンジンが必ず断ると分かるとき（競合・復帰待ち・Unity 起動中など）は、戻すボタンを出さない。
 */
export function ProjectSyncHistory({
  path,
  name,
  state,
  busy,
  deps,
  onClose,
}: {
  path: string;
  name: string;
  /** 行のいまの同期の状態（`ProjectStatus.state`）。 */
  state: string;
  busy: boolean;
  deps: ProjectSyncResolveDeps;
  onClose: () => void;
}) {
  const [page, setPage] = useState<HistoryPage | null>(null);
  const [entries, setEntries] = useState<ProjectSyncHistoryEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [viewed, setViewed] = useState<Viewed | null>(null);
  const [viewing, setViewing] = useState<string | null>(null);
  const [picks, setPicks] = useState<string[]>([]);
  const [typed, setTyped] = useState("");
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [running, setRunning] = useState(false);
  const live = useRef({ running: false, viewed: null as Viewed | null });
  live.current.viewed = viewed;

  const loadPage = useCallback(async (skip: number) => {
    setLoading(true);
    try {
      const next = await api.projectSyncHistory(path, skip, HISTORY_PAGE);
      setPage(next);
      setEntries((current) => (skip === 0 ? next.entries : [...current, ...next.entries]));
      setLoadError(null);
    } catch (err) {
      setLoadError(errorText(err));
    } finally {
      setLoading(false);
    }
  }, [path]);

  useEffect(() => {
    setEntries([]);
    setPage(null);
    setViewed(null);
    setResult(null);
    setPicks([]);
    setTyped("");
    void loadPage(0);
  }, [loadPage]);

  async function view(target: string, paths: string[]) {
    if (live.current.running || viewing) return;
    for (const item of paths) {
      const problem = relativePathProblem(item);
      if (problem) {
        setResult({ ok: false, text: problem });
        return;
      }
    }
    setViewing(target);
    setResult(null);
    try {
      const plan = await api.projectSyncRestoreView(path, target, paths);
      setViewed({ target, paths, plan });
      setPicks([]);
      setTyped("");
    } catch (err) {
      setResult({ ok: false, text: errorText(err) });
    } finally {
      setViewing(null);
    }
  }

  async function restore() {
    const current = live.current.viewed;
    if (live.current.running || !current) return;
    const { target, paths, plan } = current;
    if (plan.blocking.length > 0 || plan.changes.length === 0 || restoreBlockedText(state)) return;
    if (!await confirmAction(restoreConfirmText(name, plan))) return;
    // 確認の間に選び直されていたら送らない。
    if (live.current.running || live.current.viewed !== current) return;
    if (!deps.begin(path, RESTORING)) return;
    live.current.running = true;
    setRunning(true);
    setResult(null);
    deps.say("");
    try {
      const report = await api.projectSyncRestoreApply(path, target, paths);
      const text = restoreResultText(report);
      setResult(text);
      if (report.outcome === "restored" || report.outcome === "nothing") {
        setViewed(null);
        await loadPage(0);
      }
    } catch (err) {
      setResult({ ok: false, text: errorText(err) });
    } finally {
      live.current.running = false;
      setRunning(false);
      deps.end();
      deps.refreshSync();
    }
  }

  const locked = busy || running;
  const blockedText = restoreBlockedText(state);
  const plan = viewed?.plan ?? null;
  const pending = viewed?.plan.whole ? [...picks, ...typedPaths(typed)] : [];
  const canRestore = Boolean(plan) && !locked && pending.length === 0 && plan!.blocking.length === 0 && plan!.changes.length > 0;

  return (
    <section className="import-subpanel project-sync-panel" id="project-sync-history" aria-labelledby="project-sync-history-title" aria-busy={running || loading || undefined}>
      <h3 id="project-sync-history-title">{`履歴・過去の状態に戻す：${name}`}</h3>
      <ul className="project-sync-lines" id="project-sync-history-notes">
        {HISTORY_NOTES.map((line) => <li key={line}>{line}</li>)}
      </ul>
      {loadError && <p className="note-strong error-text" role="alert">{loadError}</p>}
      {(page?.messages ?? []).map((line) => <p key={line} className="meta">{line}</p>)}
      <ul className="project-sync-list" id="project-sync-history-list" aria-label="履歴">
        {page && entries.length === 0 && <li className="meta">履歴はありません。</li>}
        {entries.map((entry) => {
          const marks = historyMarks(entry);
          const chosen = viewed?.target === entry.id;
          return (
            <li key={entry.id} className={chosen ? "project-sync-history-entry is-focused" : "project-sync-history-entry"} data-id={entry.id} aria-current={chosen ? "true" : undefined}>
              <div className="project-sync-row-title">
                <strong className="project-sync-history-line">{historyLine(entry)}</strong>
                {marks.map((mark) => <span key={mark} className="badge">{mark}</span>)}
              </div>
              {entry.files.length > 0 && <p className="meta project-sync-path">{historyFiles(entry)}</p>}
              {!entry.current && (
                <div className="row-actions">
                  <button className="button secondary" type="button" data-action="view" disabled={locked || Boolean(viewing)} onClick={() => void view(entry.id, [])}>
                    {viewing === entry.id ? "確かめています…" : "この時点といまを比べる"}
                  </button>
                </div>
              )}
            </li>
          );
        })}
      </ul>
      <div className="row-actions project-sync-section-actions">
        {page?.next_skip != null && (
          <button className="button secondary" type="button" id="project-sync-history-more" disabled={loading || locked} onClick={() => void loadPage(page.next_skip ?? 0)}>
            {loading ? "読み込んでいます…" : "もっと読む"}
          </button>
        )}
        <button className="button secondary" type="button" id="project-sync-history-reload" disabled={loading || locked} onClick={() => void loadPage(0)}>
          履歴を読み直す
        </button>
        <button className="button secondary" type="button" id="project-sync-history-close" disabled={running} onClick={onClose}>
          閉じる
        </button>
      </div>

      {plan && viewed && (
        <div className="project-sync-plan" id="project-sync-restore">
          <h4>{`戻す先：${targetLine(plan)}`}</h4>
          {plan.target.message && <p className="meta">{plan.target.message}</p>}
          {rangeLines(plan).map((line) => <p key={line} id={line.startsWith("範囲") ? "project-sync-restore-range" : undefined}>{line}</p>)}
          <p className="note-strong" id="project-sync-restore-counts">{countsLine(plan)}</p>
          {!plan.whole && plan.selected.length > 0 && (
            <>
              <h4>戻す範囲（.meta とフォルダの中身を含む）</h4>
              <ul className="project-sync-lines" id="project-sync-restore-selected">
                {plan.selected.map((item) => <li key={item}>{item}</li>)}
              </ul>
            </>
          )}
          {plan.changes.length > 0 && (
            <>
              <h4>{plan.whole ? "変わるもの（一部だけ戻すときは選んでください）" : "変わるもの"}</h4>
              <ul className="project-sync-lines project-sync-restore-changes" id="project-sync-restore-changes">
                {plan.changes.slice(0, SHOWN_CHANGES).map((item) => (
                  <li key={item.path}>
                    {plan.whole ? (
                      <label className="check">
                        <input
                          type="checkbox"
                          className="project-sync-restore-pick"
                          data-path={item.path}
                          checked={picks.includes(item.path)}
                          disabled={locked}
                          onChange={(event) => {
                            const on = event.target.checked;
                            setPicks((current) => (on ? [...current, item.path] : current.filter((value) => value !== item.path)));
                          }}
                        />
                        {`${item.change}：${item.path}`}
                      </label>
                    ) : (
                      `${item.change}：${item.path}`
                    )}
                  </li>
                ))}
                {plan.changes.length > SHOWN_CHANGES && <li className="meta">{`ほか ${plan.changes.length - SHOWN_CHANGES} 件`}</li>}
              </ul>
            </>
          )}
          {plan.whole && (
            <label className="field">
              <span>パスで選ぶ（1 行に 1 つ。プロジェクトのフォルダからの相対パス。例：Assets/Prefabs）</span>
              <textarea id="project-sync-restore-paths" rows={2} spellCheck={false} value={typed} disabled={locked} onChange={(event) => setTyped(event.target.value)} />
            </label>
          )}
          <div className="row-actions">
            {plan.whole ? (
              <button className="button secondary" type="button" id="project-sync-restore-view-selected" disabled={locked || pending.length === 0 || Boolean(viewing)} onClick={() => void view(viewed.target, pending)}>
                選んだものだけで確かめる
              </button>
            ) : (
              <button className="button secondary" type="button" id="project-sync-restore-view-whole" disabled={locked || Boolean(viewing)} onClick={() => void view(viewed.target, [])}>
                プロジェクト全体で確かめ直す
              </button>
            )}
          </div>
          {pending.length > 0 && (
            <p className="meta" id="project-sync-restore-pending">選んだものだけを戻すときは、「選んだものだけで確かめる」を押してから戻してください。</p>
          )}
          <ul className="project-sync-lines" id="project-sync-restore-notes">
            {plan.notes.map((line) => <li key={line}>{line}</li>)}
          </ul>
          {plan.blocking.length > 0 && (
            <ul className="project-sync-lines error-text" id="project-sync-restore-blocking">
              {plan.blocking.map((line) => <li key={line}>{`戻せません：${line}`}</li>)}
            </ul>
          )}
          {blockedText ? (
            <p className="note-strong error-text" id="project-sync-restore-blocked">{blockedText}</p>
          ) : (
            <div className="row-actions">
              <button className="button primary" type="button" id="project-sync-restore-apply" disabled={!canRestore} onClick={() => void restore()}>
                {plan.whole ? "この時点に戻す…" : "選んだものをこの時点に戻す…"}
              </button>
            </div>
          )}
        </div>
      )}
      <div className="project-sync-message" id="project-sync-restore-result" role="status" aria-live="polite">
        {running && <p className="note-strong">{RESTORING}</p>}
        {result?.text.split("\n").map((line, index) => (
          <p key={`${index}-${line}`} className={result.ok ? "note-strong" : "note-strong error-text"}>{line}</p>
        ))}
      </div>
    </section>
  );
}
