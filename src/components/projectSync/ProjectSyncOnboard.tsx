import { useCallback, useRef, useState } from "react";
import { api } from "../../api";
import { confirmAction } from "../../confirm";
import {
  ONBOARD_CONFIRM,
  ONBOARD_TITLES,
  formatSize,
  ignoredLabel,
  reportText,
  type ProjectSyncPlanView,
} from "../../projectSyncProjects";
import { errorText } from "../../ui";

const RUNNING = "取り込んでいます。初回送信は大きなプロジェクトだと時間がかかります。終わるまでこの画面を閉じずにお待ちください。";

export interface OnboardDeps {
  /** 結果の文を出す（`ok` が false ならエラーの色）。 */
  say: (text: string, ok?: boolean) => void;
  /** 一覧を読み直し、`keep` を結果の文として残す。 */
  reload: (keep?: string, ok?: boolean) => Promise<void>;
  refreshSync: () => void;
}

export interface OnboardState {
  path: string | null;
  view: ProjectSyncPlanView | null;
  busy: boolean;
  progress: string;
  name: string;
  dest: string;
  setName: (value: string) => void;
  setDest: (value: string) => void;
  open: (path: string, name?: string | null, keepMessage?: boolean, inPlace?: boolean) => Promise<void>;
  run: () => Promise<void>;
  close: () => void;
  setBusy: (busy: boolean, text?: string) => void;
  /** いま動いているか（描画を待たずに分かる）。 */
  isBusy: () => boolean;
  /** いま開いているフォルダ（描画を待たずに分かる）。 */
  openPath: () => string | null;
}

/**
 * 取り込みの確認の画面（同期エンジンの画面の `openOnboard` / `runOnboard` と同じ流れ）。
 * 確認（`onboard_plan`）は何も書かない。「初回送信」は確認のダイアログのあと 1 回だけ送る。
 * エンジンは途中経過を返さないので、終わるまで画面を止めて「取り込んでいます」と出す。
 */
export function useOnboard(deps: OnboardDeps): OnboardState {
  const [path, setPath] = useState<string | null>(null);
  const [view, setView] = useState<ProjectSyncPlanView | null>(null);
  const [busy, setBusyState] = useState(false);
  const [progress, setProgress] = useState("");
  const [name, setName] = useState("");
  const [dest, setDest] = useState("");
  // 二重送信を同じ描画の中でも止めるため、最新の値は ref にも持つ。
  const live = useRef({ path: null as string | null, view: null as ProjectSyncPlanView | null, busy: false, name: "", dest: "", suggested: "" });
  live.current.name = name;
  live.current.dest = dest;

  const setBusy = useCallback((next: boolean, text = "") => {
    live.current.busy = next;
    setBusyState(next);
    setProgress(text);
  }, []);

  const close = useCallback(() => {
    live.current.path = null;
    live.current.view = null;
    live.current.suggested = "";
    setPath(null);
    setView(null);
    setDest("");
    setName("");
  }, []);

  const open = useCallback(async (target: string, repoName: string | null = null, keepMessage = false, inPlace?: boolean) => {
    if (live.current.busy) return;
    if (!keepMessage) deps.say("");
    // 別の名前で確かめ直すときは、「この場所で始める」の画面のまま。
    const keepInPlace = inPlace === undefined && target === live.current.path && live.current.view?.mode === "in-place";
    try {
      const next = await api.projectSyncOnboardPlan(target, repoName || null, Boolean(inPlace) || keepInPlace);
      // 手で書き換えていないコピー先は、新しい提案に合わせる。
      if (target !== live.current.path || !live.current.dest || live.current.dest === live.current.suggested) {
        setDest(next.suggested_dest || "");
        live.current.dest = next.suggested_dest || "";
      }
      live.current.suggested = next.suggested_dest || "";
      live.current.view = next;
      live.current.path = target;
      setView(next);
      setPath(target);
      setName(next.plan.repo_name);
      live.current.name = next.plan.repo_name;
    } catch (err) {
      deps.say(errorText(err), false);
    }
  }, [deps]);

  const run = useCallback(async () => {
    const current = live.current;
    const plan = current.view?.plan;
    if (current.busy || !current.view || !plan?.can_run || !current.path) return;
    const repoName = current.name.trim();
    if (repoName !== plan.repo_name) {
      deps.say("名前を変えたときは「この名前でもう一度確認」を押してください。", false);
      return;
    }
    if (!await confirmAction(ONBOARD_CONFIRM)) return;
    if (live.current.busy) return;
    const target = current.path;
    const mode = current.view.mode;
    deps.say("");
    setBusy(true, RUNNING);
    let result = "";
    let ok = true;
    let reopen: string | null = null;
    try {
      const report = mode === "copy"
        ? await api.projectSyncOnboardCopy(target, current.dest.trim(), repoName)
        : mode === "in-place"
          ? await api.projectSyncOnboardInPlace(target, repoName)
          : await api.projectSyncOnboardRun(target, repoName);
      result = reportText(report);
      ok = report.status === "done";
      if (report.status === "done") {
        close();
      } else if (report.status === "partial") {
        // コピーができた（またはここに作った）ので、そのフォルダの続きとして開き直す。
        reopen = report.path;
      } else if (report.plan) {
        const next = { ...current.view, plan: report.plan };
        live.current.view = next;
        setView(next);
      }
    } catch (err) {
      result = errorText(err);
      ok = false;
    } finally {
      setBusy(false);
    }
    await deps.reload(result, ok);
    if (reopen) await open(reopen, null, true, false);
    deps.refreshSync();
  }, [close, deps, open, setBusy]);

  const isBusy = useCallback(() => live.current.busy, []);
  const openPath = useCallback(() => live.current.path, []);

  return { path, view, busy, progress, name, dest, setName, setDest, open, run, close, setBusy, isBusy, openPath };
}

function Lines({ title, items, stop = false }: { title: string; items: string[] | undefined; stop?: boolean }) {
  if (!items || items.length === 0) return null;
  return (
    <>
      <h4>{title}</h4>
      <ul className={stop ? "project-sync-lines error-text" : "project-sync-lines"}>
        {items.map((text, index) => <li key={`${index}-${text}`}>{text}</li>)}
      </ul>
    </>
  );
}

/** 取り込みの確認の画面。 */
export function ProjectSyncOnboardPanel({ onboard, onClone, cloneBusy }: {
  onboard: OnboardState;
  onClone: () => void;
  cloneBusy: boolean;
}) {
  const { view, busy } = onboard;
  if (!view) return null;
  const plan = view.plan;
  const copy = view.mode === "copy";
  const taken = Boolean(plan.name_taken);
  const destLabel = copy && taken
    ? "コピー先、または clone 先のフォルダ（存在しないか空のフォルダ）"
    : taken
      ? "clone 先のフォルダ（存在しないか空のフォルダ）"
      : "コピー先のフォルダ（存在しないか空のフォルダ）";
  const blocks = (plan.integrity?.findings ?? [])
    .filter((item) => item.severity === "block")
    .map((item) => `${item.code}: ${item.path}（${item.detail}）`);
  const locked = busy || cloneBusy;

  return (
    <section className="import-subpanel project-sync-panel" id="project-sync-onboard" aria-labelledby="project-sync-onboard-title" aria-busy={locked || undefined}>
      <h3 id="project-sync-onboard-title">{`${ONBOARD_TITLES[view.mode] ?? "取り込み"}：${plan.folder_name}`}</h3>
      <p className="meta">
        検査はファイルを書き換えずに行います。「初回送信」を押すと、git init と雛形の配置、サーバーへの非公開リポジトリの作成、初回送信（ロック → LFS → main → 解放）までを続けて行います。途中で止まっても作ったものは消さず、続きから再開できます。
      </p>
      <label className="field">
        <span>リポジトリ名（英数字と - _ .）</span>
        <input id="project-sync-onboard-name" type="text" spellCheck={false} autoComplete="off" value={onboard.name} disabled={locked} onChange={(event) => onboard.setName(event.target.value)} />
      </label>
      {(copy || taken) && (
        <label className="field">
          <span>{destLabel}</span>
          <input id="project-sync-onboard-dest" type="text" spellCheck={false} value={onboard.dest} disabled={locked} onChange={(event) => onboard.setDest(event.target.value)} />
        </label>
      )}
      <div className="project-sync-plan" id="project-sync-onboard-body">
        <p className="meta">{`サーバー：${view.server_url}（${plan.owner || "未確認"}）`}</p>
        <p>{`送るファイル ${plan.files} 件・${formatSize(plan.bytes)}（うち LFS ${plan.lfs_files} 件・${formatSize(plan.lfs_bytes)}）`}</p>
        <p className="meta">{`Unity ${plan.unity_version || "不明"}`}</p>
        {view.mode === "in-place" && (
          <p className="note-strong">コピーを作らず、このフォルダ（ALCOM の一覧にあるもの）にそのまま同期の準備を足します。下の「このフォルダに書くもの」以外は消さず、移動せず、中身も変えません。</p>
        )}
        {view.mode !== "copy" && <Lines title="このフォルダに書くもの" items={plan.writes} />}
        <Lines title="止める理由" items={[...(plan.stop_reasons ?? []), ...blocks]} stop />
        <Lines title="確認してください（送信は止めません）" items={plan.warnings} />
        <Lines title="送らないもの" items={(plan.ignored ?? []).map(ignoredLabel)} />
        <Lines title="前回の取り込みで残っているもの" items={plan.leftovers} />
        {plan.name_taken && (
          <p className="note-strong error-text">{`サーバーに同じ名前のリポジトリ「${plan.name_taken.name}」があります。自動では結び付けず、どちらも変更していません。`}</p>
        )}
      </div>
      <p className="note-strong" id="project-sync-onboard-progress" role="status" aria-live="polite">{onboard.progress}</p>
      {plan.name_taken && (
        <div className="row-actions" id="project-sync-onboard-choices">
          <button className="button secondary" type="button" id="project-sync-onboard-rename" disabled={locked || !plan.alternative_name} onClick={() => { if (plan.alternative_name && onboard.path) void onboard.open(onboard.path, plan.alternative_name); }}>
            別の名前で登録する
          </button>
          <button className="button secondary" type="button" id="project-sync-onboard-clone-instead" disabled={locked} onClick={onClone}>
            サーバー側を別のフォルダに clone する
          </button>
        </div>
      )}
      <div className="row-actions">
        <button className="button secondary" type="button" id="project-sync-onboard-check" disabled={locked} onClick={() => { if (onboard.path) void onboard.open(onboard.path, onboard.name.trim()); }}>
          この名前でもう一度確認
        </button>
        <button className="button primary" type="button" id="project-sync-onboard-run" disabled={locked || !plan.can_run} onClick={() => void onboard.run()}>
          {view.mode === "in-place" ? "この場所で始める（初回送信）" : "初回送信"}
        </button>
        <button className="button secondary" type="button" id="project-sync-onboard-close" disabled={locked} onClick={onboard.close}>
          閉じる
        </button>
      </div>
    </section>
  );
}
