/**
 * 「プロジェクト同期」のプロジェクトの一覧・同期・受け取り（docs/project-sync.md）の型と、表示の文の組み立て。
 * 同期エンジン（vcc-git-sync）が返すものは、エンジンの形（snake_case）のまま受け取る。
 * 言い方は同期エンジンの画面（apps/desktop/ui/app.js）に合わせている。
 */

/** エンジンの一覧の 1 行（`registry::ProjectRow`）。 */
export interface ProjectSyncRow {
  path: string;
  normalized_path: string;
  name: string;
  /** `alcom` か `manual`。 */
  source: string;
  source_label: string;
  registration: string;
  list_label: string;
  enabled: boolean;
  stored: boolean;
  stored_enabled: boolean;
  /** オンにできるときだけ true。 */
  switch_enabled: boolean;
  switch_reason: string;
  can_disable: boolean;
  can_remove: boolean;
  sandbox: boolean;
  real_project: boolean;
  in_place: boolean;
  repo_ready: boolean;
  folder_exists: boolean;
  record_only: boolean;
  remote: string | null;
  project_id: string | null;
  /** `onboard`（取り込む）、`copy`（コピーを作って取り込む）、`retry`（続きから）、または空。 */
  onboard: string;
  unpushed: number;
  release_pending: boolean;
  can_relocate: boolean;
}

export interface ProjectSyncRegistry {
  config_path: string;
  vcc_root: string;
  message: string;
  used_source: string | null;
  warnings: string[];
  projects: ProjectSyncRow[];
  tray: { label: string; detail: string; enabled_count: number };
  config_readable: boolean;
  config_writable: boolean;
}

/** 同期の状態の 1 件（`autosync::ProjectStatus`）。 */
export interface ProjectSyncLiveStatus {
  path: string;
  name: string;
  state: string;
  phase: string;
  message: string;
  dirty: boolean;
  unity_running: boolean;
  unity_source: string;
  unity_process_check: string;
  last_run: string | null;
  last_ok: string | null;
  lock_owner?: string | null;
  lock_heartbeat_at?: string | null;
  lock_stale?: boolean;
  lock_oid?: string | null;
  waiting_launch?: boolean;
}

/**
 * 同期の知らせ（`service::StoredNotice`）。`project` はプロジェクトの名前（始められなかったときはパス）で、表示に使う。
 * `path` はプロジェクトのフォルダ（一覧の行の `path`・`ProjectSyncLiveStatus.path` と同じ書き方）で、行を探すのに使う。
 */
export interface ProjectSyncNotice {
  id: number;
  project: string;
  path: string;
  kind: "conflict" | "lock" | "offline" | "error" | "peer-conflict" | string;
  key?: string;
  title: string;
  message: string;
  at: string;
}

/** `project_sync_sync_status`。このアプリの形（camelCase）。 */
export interface ProjectSyncSnapshot {
  projects: ProjectSyncLiveStatus[];
  notices: ProjectSyncNotice[];
  label: string;
  detail: string;
  running: boolean;
  startError: string | null;
  /** バックグラウンド動作が効いている（窓を閉じても同期が続く）。 */
  backgroundMode: boolean;
}

export interface ProjectSyncMutation {
  message: string;
  changed: boolean;
  project: ProjectSyncRow | null;
  registry: ProjectSyncRegistry;
}

export interface ProjectSyncSwitched<T> {
  result: T;
  registry: ProjectSyncRegistry;
}

export interface ProjectSyncSwitchOff {
  path: string;
  /** `off`、`choose`（未送信があるので聞く。まだオン）、`failed`（送れなかった。まだオン）。 */
  state: string;
  unpushed: number;
  last_commit_at: string | null;
  committed: boolean;
  conflict: boolean;
  lock: string;
  message: string;
  details: string[];
}

export interface ProjectSyncSwitchOn {
  message: string;
  resume: unknown;
}

export interface ProjectSyncServerRepo {
  id?: number;
  owner?: string;
  name: string;
  clone_url?: string;
  updated_at: string;
  size_kb: number;
}

export interface ProjectSyncPlan {
  path?: string;
  folder_name: string;
  repo_name: string;
  owner: string;
  can_run: boolean;
  name_taken: ProjectSyncServerRepo | null;
  alternative_name: string | null;
  integrity: { blocking: boolean; findings: { severity: string; code: string; path: string; detail: string }[] };
  stop_reasons: string[];
  files: number;
  bytes: number;
  lfs_files: number;
  lfs_bytes: number;
  ignored: { path: string; kind: string }[];
  warnings: string[];
  unity_version: string | null;
  leftovers: string[];
  in_place?: boolean;
  writes?: string[];
}

export interface ProjectSyncPlanView {
  /** `onboard`、`copy`、`retry`、`in-place`。 */
  mode: string;
  plan: ProjectSyncPlan;
  suggested_dest: string;
  server_url: string;
}

export interface ProjectSyncOnboardReport {
  /** `done`、`partial`、`blocked`、`name-taken` など。 */
  status: string;
  message: string;
  path: string;
  plan: ProjectSyncPlan | null;
  leftovers: string[];
  warnings: string[];
  steps?: string[];
}

export interface ProjectSyncServerProject {
  repo: ProjectSyncServerRepo;
  project_id?: string;
  created_by: string;
  created_at: string;
  local_path?: string | null;
}

export interface ProjectSyncServerView {
  server_url: string;
  clone_root: string;
  owner: string;
  projects: ProjectSyncServerProject[];
  here: ProjectSyncServerProject[];
  skipped: number;
  warnings: string[];
}

export interface ProjectSyncCloneOutcome {
  status: string;
  message: string;
  path: string;
  alcom_hint: string;
  warnings: string[];
  enabled: boolean;
  registry_note: string | null;
}

export interface ProjectSyncLaunchOutcome {
  launched: boolean;
  reason: string;
  editor: string;
  lock_owner?: string | null;
  lock_heartbeat_at?: string | null;
  lock_stale?: boolean;
  lock_oid?: string | null;
}

export interface ProjectSyncSessionLock {
  state: string;
  acquired: boolean;
  oid: string;
  owner_host: string | null;
  heartbeat_at: string | null;
  message: string;
}

/** エンジンの設定（`autosync::AutoSettings`）。サーバーとユーザー名は登録の欄が持つ。 */
export interface ProjectSyncEngineSettings {
  debounce_seconds: number;
  pull_interval_seconds: number;
  retry_seconds: number;
  server_url: string;
  username: string;
  clone_root: string;
  unity_path: string;
  plain_http_allowed: string[];
}

export const NOTICE_KIND_LABEL: Record<string, string> = {
  conflict: "競合",
  lock: "ロック",
  offline: "オフライン",
  error: "エラー",
  "peer-conflict": "相手の競合",
};

export const STATE_LABEL: Record<string, string> = {
  starting: "確認中",
  idle: "同期済み",
  waiting: "保存が落ち着くまで待機中",
  "unity-running": "Unity 起動中（待機）",
  "paused-conflict": "競合（選択が必要）",
  "paused-open-unsynced": "要対応（同期の途中で Unity が開かれました）",
  "paused-missing": "一時停止（フォルダなし）",
  "unity-crash-suspected": "要確認（Unity の異常終了の疑い）",
  offline: "オフライン",
  locked: "ロック待ち",
  "waiting-launch": "相手の終了待ち",
  "lock-lost": "一時停止（ロック喪失）",
  "paused-lock-lost": "一時停止（ロック喪失）",
  error: "エラー",
};

export function stateLabel(state: string): string {
  return STATE_LABEL[state] ?? state;
}

/** 止まっていて利用者の操作が要る状態。表示は注意の色にする。 */
export const ATTENTION_STATES = new Set([
  "paused-conflict",
  "paused-open-unsynced",
  "paused-missing",
  "unity-crash-suspected",
  "error",
  "lock-lost",
  "paused-lock-lost",
]);

/** 「同期してから Unity を開く」を出さない状態（代わりに何をするかを出す）。 */
export const NO_LAUNCH = new Set([
  "paused-conflict",
  "paused-open-unsynced",
  "paused-missing",
  "unity-crash-suspected",
  "unity-running",
  "waiting-launch",
  "lock-lost",
  "paused-lock-lost",
]);

/** Unity を閉じたあともロック喪失が確認待ちで止まっている状態か。 */
export function isLockLostStatus(status: Pick<ProjectSyncLiveStatus, "state" | "phase"> | undefined): boolean {
  if (!status || status.state === "unity-running") return false;
  return status.state === "lock-lost" || status.state === "paused-lock-lost" || (status.state === "locked" && status.phase === "lock-lost");
}

/**
 * 止まっていて、利用者が選ぶまで止めたままの状態（競合と、同期の途中で Unity が開かれた状態）で、
 * 行に書く何をすればよいか。選ぶ画面は行のボタンから開く。
 */
export function pausedText(state: string): string | null {
  if (state === "paused-conflict") {
    return "競合しているため、このプロジェクトの同期を止めています（このPCと相手のPCの両方の内容は残っています）。「競合を解決する」で、ファイルごとにどちらを採用するか選んでください。選ぶまで止めたままです。";
  }
  if (state === "paused-open-unsynced") {
    return "Unity を閉じてから「復帰の操作を選ぶ」で、「同期をやり直す」か「この状態を記録する」を選んでください。選ぶまで自動同期は止めたままです。";
  }
  if (state === "lock-lost" || state === "paused-lock-lost") {
    return "Unity を開いている間に別の PC にロックが移ったため、この PC の変更は送らずに残してあります。相手の PC の変更を確かめたあと「確認して同期を再開…」を押すと同期を再開します（同じファイルを両方が変えていた場合は競合の解決画面が出ます）。";
  }
  return null;
}

/** ほかの PC がロックを持っているときの補助行。 */
export function peerLockDetail(lock: {
  lock_owner?: string | null;
  lock_heartbeat_at?: string | null;
  lock_stale?: boolean;
}): string | null {
  if (!lock.lock_owner) return null;
  const time = lock.lock_heartbeat_at ? `（最終確認：${formatLocalTime(lock.lock_heartbeat_at)}）` : "";
  const stale = lock.lock_stale ? "・応答が途絶えています" : "";
  return `使用中：${lock.lock_owner}${time}${stale}`;
}

/**
 * 「同期してから Unity を開く」が相手のロックで止まったときに見たロックの補助行。そのときに見たもので、
 * いまも持っているとは限らないので、そう書く。
 */
export function blockedLockDetail(lock: {
  lock_owner?: string | null;
  lock_heartbeat_at?: string | null;
  lock_stale?: boolean;
}): string | null {
  if (!lock.lock_owner) return null;
  const time = lock.lock_heartbeat_at ? `（最後の応答：${formatLocalTime(lock.lock_heartbeat_at)}）` : "";
  const stale = lock.lock_stale ? "・応答が途絶えています" : "";
  return `起動しようとしたとき、${lock.lock_owner} が使用中でした${time}${stale}`;
}

export interface PeerLock {
  lock_owner: string;
  lock_heartbeat_at: string | null;
  lock_stale: boolean;
  lock_oid: string | null;
}

/**
 * 状態のロックの欄（`lock_owner` など）を、いまのほかの PC のロックとして使ってよいときだけ返す。
 * エンジンがロックを読み直すのはロック待ち・起動待ち・Unity 起動中の間だけで、競合などで止まった行には
 * 前に見た値が残ることがあるため、ほかの状態では使わない。
 */
export function liveStatusLock(status: ProjectSyncLiveStatus | undefined): PeerLock | null {
  if (!status?.lock_owner || isLockLostStatus(status)) return null;
  const live = status.state === "locked" || status.state === "waiting-launch" || Boolean(status.waiting_launch) || status.state === "unity-running";
  if (!live) return null;
  return {
    lock_owner: status.lock_owner,
    lock_heartbeat_at: status.lock_heartbeat_at ?? null,
    lock_stale: Boolean(status.lock_stale),
    lock_oid: status.lock_oid ?? null,
  };
}

/** ロックではもう止まっていない行の状態（同期済み・保存待ち、または競合・復帰が要るで止まり、そちらの知らせが出ている）。 */
const LOCK_SETTLED_STATES = new Set(["idle", "waiting", "paused-conflict", "paused-open-unsynced"]);

/**
 * ロックの知らせ（「ロックで送れません」など）のうち、その行がもうロックで止まっていないもの（消してよいもの）の id。
 * 行が見つからない・確認中・オフライン・ロック待ち・Unity 起動中（相手のロックの知らせはこの間に出る）・起動待ちの間は残す。
 * ロック以外の知らせ（競合・エラーなど）には触れない。
 */
export function settledLockNoticeIds(notices: ProjectSyncNotice[], statuses: ProjectSyncLiveStatus[]): number[] {
  const byPath = new Map(statuses.map((status) => [status.path, status]));
  return notices
    .filter((notice) => {
      if (notice.kind !== "lock" || !notice.path) return false;
      const status = byPath.get(notice.path);
      return Boolean(status) && LOCK_SETTLED_STATES.has(status!.state) && !status!.waiting_launch;
    })
    .map((notice) => notice.id);
}

// RFC 3339 の時刻（`2026-12-04T05:26:51.306Z`、`2026-12-04T14:26:51+09:00`）。
const RFC3339_TIME = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/g;

/** エンジンの文に入っている RFC 3339 の時刻を、行と同じ地方時の書き方にする（読めない時刻はそのまま）。 */
export function localTimesInText(text: string): string {
  return text.replace(RFC3339_TIME, (match) => {
    const local = formatLocalTime(match);
    return local === "—" ? match : local;
  });
}

export const CRASH_TEXT =
  "対処：Unity Hub か ALCOM でこのプロジェクトを一度開き、Unity を普通に閉じてください。Unity が Temp/UnityLockfile を片付けると、同期が自動で再開します（このアプリは lockfile を消しません）。";

export const LAUNCH_WAIT_TEXT =
  "同期してから Unity を起動します。取得と送信が終わるまでお待ちください（自動同期の途中なら、その終わりを待ちます）。";

/** 「同期してから Unity を開く」の結果の 1 行。 */
export function launchText(outcome: ProjectSyncLaunchOutcome): string {
  return outcome.launched
    ? `同期が終わったので Unity を起動しました（${outcome.editor}）。`
    : `Unity は起動していません。${localTimesInText(outcome.reason)}`;
}

export function formatSize(size: number | null | undefined): string {
  if (size === null || size === undefined) return "—";
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

/** 時刻はこの PC の時刻とタイムゾーン名で出す（相手の PC のタイムゾーンでも同じに読める）。 */
export function formatLocalTime(value: string | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString("ja-JP", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
    timeZoneName: "short",
  });
}

/** clone 先の既定（`clone_root` の下にリポジトリ名）。区切りは既定のフォルダの書き方に合わせる。 */
export function joinPath(root: string, name: string): string {
  if (!root) return name;
  const sep = root.includes("\\") && !root.includes("/") ? "\\" : "/";
  return root.endsWith(sep) ? `${root}${name}` : `${root}${sep}${name}`;
}

export function ignoredLabel(entry: { path: string; kind: string }): string {
  if (entry.kind === "unity") return `${entry.path}（Unity が作り直すもの）`;
  if (entry.kind === "packages") return `${entry.path}（各PCで vrc-get resolve が復元するもの）`;
  return entry.path;
}

/** 取り込み・取り込みをやめたときの結果の文。 */
export function reportText(report: Pick<ProjectSyncOnboardReport, "message" | "warnings" | "leftovers">): string {
  const parts = [report.message, ...(report.warnings ?? []).map((warning) => `注意：${warning}`)];
  if (report.leftovers && report.leftovers.length) parts.push(`残っているもの：${report.leftovers.join("、")}`);
  return parts.filter(Boolean).join("\n");
}

export const ONBOARD_TITLES: Record<string, string> = {
  onboard: "取り込み",
  copy: "コピーを作って取り込み",
  retry: "取り込みの再開",
  "in-place": "この場所で同期を始める",
};

/** 「初回送信」の前の確認（同期エンジンの画面の説明と同じ）。 */
export const ONBOARD_CONFIRM =
  "「初回送信」を押すと、git init と雛形の配置、サーバーへの非公開リポジトリの作成、初回送信（ロック → LFS → main → 解放）までを続けて行います。途中で止まっても作ったものは消さず、続きから再開できます。";

/** オフにする前の確認（同期エンジンの画面のオフの欄の説明と同じ）。 */
export const SWITCH_OFF_NOTE =
  "オフにしても、ファイル、.git、未送信の commit、退避ブランチ、サーバーのデータは消しません。このPCが持っているロックは、未送信の有無にかかわらず解放します（他のPCのロックは消しません）。";

/** オフにしようとして未送信があったときの問い。最終の commit の時刻はこの PC の時刻で出す。 */
export function switchOffText(result: ProjectSyncSwitchOff): string {
  if (result.state === "choose" && result.unpushed > 0 && result.last_commit_at) {
    return `このPCに未送信の変更が ${result.unpushed} 件あります（最終：${formatLocalTime(result.last_commit_at)}）。`;
  }
  return result.message;
}

/** 途中で止まっている行（起動時の Git のロックなど）。状態が落ち着いたら一覧を読み直す。 */
export function isBusyRow(row: ProjectSyncRow): boolean {
  return Boolean((row.enabled && !row.can_disable) || row.switch_reason?.includes("途中"));
}

/** スイッチを使えるかが変わりうる状態。 */
export function isSwitchBlockingState(state: string): boolean {
  return state === "starting" || state === "unity-running" || state === "paused-missing" || state === "waiting-launch";
}

/**
 * 同期の状態が変わったときに、一覧（スイッチを使えるか）を読み直すか。同期エンジンの画面の
 * `maybeRefreshProjects` と同じ判断。`settled` は、途中だった行が落ち着いた状態を覚えておく（同じ状態で何度も読まない）。
 */
export function needsRelist(
  previous: Map<string, string>,
  next: ProjectSyncLiveStatus[],
  rows: ProjectSyncRow[] | null,
  settled: Map<string, string>,
): boolean {
  let need = false;
  const states = new Map(next.map((status) => [status.path, status.state]));
  for (const [path, state] of states) {
    const prev = previous.get(path);
    if (prev !== undefined && prev !== state && (isSwitchBlockingState(prev) || isSwitchBlockingState(state))) need = true;
  }
  for (const row of rows ?? []) {
    if (!isBusyRow(row)) {
      settled.delete(row.path);
      continue;
    }
    const state = states.get(row.path);
    if (state && state !== "starting" && state !== "unity-running" && settled.get(row.path) !== state) {
      settled.set(row.path, state);
      need = true;
    }
  }
  return need;
}

/**
 * 知らせから、その行を探す。知らせの `path` は行と同じ書き方なので、まずそれで探す（同じ名前の行が
 * 2 つあっても取り違えない）。`path` があって一覧に無いとき（外した後など）は決めない（null。名前では探さない）。
 * `path` が空のときだけ、前と同じく `project`（プロジェクトの名前。同期を始められなかったときはパス）で探し、
 * 同じ名前の行が 2 つ以上あるときは決めない（null）。Rust の `notify::row_for_notice` と同じ考え方。
 */
export function noticeRowPath(notice: ProjectSyncNotice, rows: ProjectSyncRow[], statuses: ProjectSyncLiveStatus[]): string | null {
  if (notice.path) {
    const row = rows.find((item) => item.path === notice.path) ?? statuses.find((status) => status.path === notice.path);
    return row ? row.path : null;
  }
  const byPath = rows.find((row) => row.path === notice.project);
  if (byPath) return byPath.path;
  const live = statuses.filter((status) => status.name === notice.project);
  if (live.length === 1) return live[0].path;
  const named = rows.filter((row) => row.name === notice.project);
  return named.length === 1 ? named[0].path : null;
}

/** 行への行き先（ほかの画面や、のちの OS の通知から、その行を開く）。 */
export function projectSyncRowHref(path: string): string {
  return `#/project-sync/item/${encodeURIComponent(path)}`;
}
