/**
 * `npm run dev` の見本で使う「プロジェクト同期」の最小の代わり。切り替えと表示だけを再現する。
 * サーバーへの登録は見本ではできない（同期エンジンはデスクトップアプリの中だけで動く）。
 */
import type { ProjectSyncEnvironment, ProjectSyncStatus, ProjectSyncTokenState } from "../projectSync";

const PREVIEW_ONLY = "見本ではサーバーに登録できません。デスクトップアプリで試してください";

const preview = { enabled: false };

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

/** 扱うコマンドなら `{ value }`、ほかは null。オフの間は本物と同じくエラーにする。 */
export function previewProjectSyncDispatch(command: string, args: Record<string, unknown>): { value: unknown } | null {
  if (!command.startsWith("project_sync_")) return null;
  if (command === "project_sync_status") return { value: { enabled: preview.enabled } satisfies ProjectSyncStatus };
  if (command === "project_sync_set_enabled") {
    preview.enabled = Boolean(args.enabled);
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
      throw new Error(PREVIEW_ONLY);
    default:
      return null;
  }
}
