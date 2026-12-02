/**
 * `npm run dev` の見本で使う「プロジェクト同期」の最小の代わり。切り替えと表示だけを再現する。
 * サーバーへの登録や、プロジェクトの同期・取り込み・clone は見本ではできない（同期エンジンはデスクトップアプリの中だけで動く）。
 * 一覧・状態・知らせ・サーバーの一覧は、架空の決まった値を返す。
 */
import type { ProjectSyncEnvironment, ProjectSyncStatus, ProjectSyncTokenState } from "../projectSync";
import type {
  ProjectSyncEngineSettings,
  ProjectSyncLiveStatus,
  ProjectSyncNotice,
  ProjectSyncRegistry,
  ProjectSyncRow,
  ProjectSyncServerView,
  ProjectSyncSnapshot,
} from "../projectSyncProjects";

const PREVIEW_ONLY = "見本ではサーバーに登録できません。デスクトップアプリで試してください";
const PREVIEW_ONLY_PROJECTS = "見本ではプロジェクトを操作できません。デスクトップアプリで試してください";

const ROOT = "C:\\Example\\UnityProjects";
const SANDBOX = "C:\\Example\\vcc-git-sync-projects";

const preview = { enabled: false, notices: [] as ProjectSyncNotice[] };

function tokenState(): ProjectSyncTokenState {
  return {
    server_url: "",
    username: "",
    registered: false,
    signed_in: false,
    helper_problem: null,
    transport: "",
    unencrypted_note: null,
    plain_http_allowed: false,
    check: null,
  };
}

function row(name: string, folder: string, overrides: Partial<ProjectSyncRow>): ProjectSyncRow {
  const path = `${folder}\\${name}`;
  return {
    path,
    normalized_path: path.toLowerCase(),
    name,
    source: "alcom",
    source_label: "ALCOM",
    registration: "unmanaged",
    list_label: "",
    enabled: false,
    stored: false,
    stored_enabled: false,
    switch_enabled: false,
    switch_reason: "",
    can_disable: false,
    can_remove: false,
    sandbox: false,
    real_project: false,
    in_place: false,
    repo_ready: false,
    folder_exists: true,
    record_only: false,
    remote: null,
    project_id: null,
    onboard: "",
    unpushed: 0,
    release_pending: false,
    can_relocate: false,
    ...overrides,
  };
}

function registry(): ProjectSyncRegistry {
  const projects = [
    row("MyWorld", ROOT, {
      registration: "enabled", list_label: "同期オン", enabled: true, stored: true, stored_enabled: true,
      can_disable: true, real_project: true, repo_ready: true, switch_reason: "この場所で同期しています。",
    }),
    row("SharedWorld", SANDBOX, {
      source: "manual", source_label: "手動", registration: "enabled", list_label: "同期オン", enabled: true, stored: true,
      stored_enabled: true, can_disable: true, sandbox: true, repo_ready: true, switch_reason: "同期中のコピーです。",
    }),
    row("MyAvatar", SANDBOX, {
      source: "manual", source_label: "手動", list_label: "未取り込み", stored: true, can_remove: true, sandbox: true,
      onboard: "onboard", switch_reason: "まだサーバーにありません。「取り込む」で初回送信します。",
    }),
    row("TestWorld", ROOT, {
      list_label: "読み取りのみ", onboard: "copy", in_place: true,
      switch_reason: "ALCOM の実フォルダです。この場所で始めるか、コピーを作って取り込めます。",
    }),
    row("OldWorld", SANDBOX, {
      source: "manual", source_label: "手動", registration: "missing", list_label: "一時停止（フォルダなし）", stored: true,
      stored_enabled: false, can_remove: true, folder_exists: false, can_relocate: true,
      switch_reason: "フォルダが見つかりません。新しい場所を指定するか、一覧から外してください。",
    }),
  ];
  return {
    config_path: "",
    vcc_root: "",
    message: "",
    used_source: "alcom",
    warnings: [],
    projects,
    tray: { label: "同期オン 2 件", detail: "", enabled_count: 2 },
    config_readable: true,
    config_writable: true,
  };
}

function statuses(): ProjectSyncLiveStatus[] {
  const base = { phase: "", dirty: false, unity_running: false, unity_source: "", unity_process_check: "ok", last_run: "2026-12-01T09:30:00Z" };
  return [
    { ...base, path: `${ROOT}\\MyWorld`, name: "MyWorld", state: "idle", message: "", last_ok: "2026-12-01T09:30:00Z" },
    {
      ...base,
      path: `${SANDBOX}\\SharedWorld`,
      name: "SharedWorld",
      state: "paused-conflict",
      phase: "paused-conflict",
      message: "pc-a と同じファイルを変更していたため、競合として退避しました。",
      last_ok: null,
    },
  ];
}

function snapshot(): ProjectSyncSnapshot {
  return {
    projects: statuses(),
    notices: preview.notices,
    label: "要対応 1 件",
    detail: "競合しています。一覧を開いて、ファイルごとにどちらを採用するか選んでください",
    running: true,
    startError: null,
  };
}

function serverView(): ProjectSyncServerView {
  return {
    server_url: "http://forgejo.example.test:3000/",
    clone_root: SANDBOX,
    owner: "alice",
    projects: [
      {
        repo: { name: "SharedAvatar", updated_at: "2026-11-30T12:00:00Z", size_kb: 52_000 },
        created_by: "pc-a",
        created_at: "2026-11-28T08:00:00Z",
      },
    ],
    here: [],
    skipped: 0,
    warnings: [],
  };
}

function engineSettings(): ProjectSyncEngineSettings {
  return {
    debounce_seconds: 20,
    pull_interval_seconds: 600,
    retry_seconds: 60,
    server_url: "",
    username: "",
    clone_root: "",
    unity_path: "",
    plain_http_allowed: [],
  };
}

function resetNotices() {
  preview.notices = [
    {
      id: 1,
      project: "SharedWorld",
      kind: "conflict",
      title: "競合しました",
      message: "pc-a と同じファイルを変更していました。両方の内容を残しています。",
      at: "2026-12-01T09:31:00Z",
    },
  ];
}

/** 扱うコマンドなら `{ value }`、ほかは null。オフの間は本物と同じくエラーにする。 */
export function previewProjectSyncDispatch(command: string, args: Record<string, unknown>): { value: unknown } | null {
  if (!command.startsWith("project_sync_")) return null;
  if (command === "project_sync_status") return { value: { enabled: preview.enabled } satisfies ProjectSyncStatus };
  if (command === "project_sync_set_enabled") {
    preview.enabled = Boolean(args.enabled);
    if (preview.enabled) resetNotices();
    return { value: { enabled: preview.enabled } satisfies ProjectSyncStatus };
  }
  if (!preview.enabled) {
    throw new Error("プロジェクト同期はオフです。設定の「Unity」→「プロジェクト同期」をオンにしてください");
  }
  switch (command) {
    case "project_sync_environment":
      return { value: { git: "git version 2.47.0 (見本)", gitLfs: "git-lfs/3.6.0 (見本)" } satisfies ProjectSyncEnvironment };
    case "project_sync_token_state":
      return { value: tokenState() };
    case "project_sync_pair":
    case "project_sync_connect":
    case "project_sync_token_forget":
    case "project_sync_set_server":
      throw new Error(PREVIEW_ONLY);
    case "project_sync_projects":
      return { value: registry() };
    case "project_sync_sync_status":
      return { value: snapshot() };
    case "project_sync_server_projects":
      return { value: serverView() };
    case "project_sync_settings":
      return { value: engineSettings() };
    case "project_sync_dismiss": {
      const id = args.id;
      preview.notices = typeof id === "number" ? preview.notices.filter((notice) => notice.id !== id) : [];
      return { value: undefined };
    }
    case "project_sync_add":
    case "project_sync_remove":
    case "project_sync_switch_on":
    case "project_sync_switch_off":
    case "project_sync_relocate":
    case "project_sync_onboard_plan":
    case "project_sync_onboard_run":
    case "project_sync_onboard_in_place":
    case "project_sync_onboard_copy":
    case "project_sync_onboard_abandon":
    case "project_sync_clone":
    case "project_sync_save_settings":
    case "project_sync_launch_unity":
    case "project_sync_open_folder":
      throw new Error(PREVIEW_ONLY_PROJECTS);
    default:
      return null;
  }
}
