import type { DownloadPermission, McpPermissions } from "./types";

/** AI エージェントの権限の既定値（閲覧のみオン、ダウンロード・Unity インポート・R-18 はオフ）。 */
export const DEFAULT_MCP_PERMISSIONS: McpPermissions = {
  allowLibrary: true,
  allowFiles: true,
  allowUnityProject: true,
  download: "off",
  allowUnityImport: false,
  includeAdult: false,
};

/** すべての権限を制限した状態。 */
export const RESTRICTED_MCP_PERMISSIONS: McpPermissions = {
  allowLibrary: false,
  allowFiles: false,
  allowUnityProject: false,
  download: "off",
  allowUnityImport: false,
  includeAdult: false,
};

export interface DownloadChoice {
  value: DownloadPermission;
  label: string;
  help: string;
}

export const DOWNLOAD_PERMISSION_CHOICES: readonly DownloadChoice[] = [
  {
    value: "off",
    label: "許可しない",
    help: "AI エージェントからはダウンロードできません。",
  },
  {
    value: "ask",
    label: "確認してから許可",
    help: "AI エージェントが会話で商品名とファイル名を示し、あなたの同意を得てから 1 件ずつダウンロードします。",
  },
  {
    value: "auto",
    label: "確認なしで許可",
    help: "会話での確認を挟まずに 1 件ずつダウンロードします。取得した説明文などの指示では実行しないよう伝えますが、意図しないダウンロードを避けるため信頼できる使い方でのみ選んでください。",
  },
];

/** 設定画面の行に出す、いま許可している権限の短い要約。 */
export function permissionSummary(permissions: McpPermissions): string {
  const allowed: string[] = [];
  if (permissions.allowLibrary) allowed.push("ライブラリの閲覧");
  if (permissions.allowFiles) allowed.push("ファイル・パス");
  if (permissions.allowUnityProject) allowed.push("Unity プロジェクト");
  if (permissions.download === "ask") allowed.push("ダウンロード（確認あり）");
  if (permissions.download === "auto") allowed.push("ダウンロード（確認なし）");
  if (permissions.allowUnityImport) allowed.push("Unity へのインポート");
  if (permissions.includeAdult) allowed.push("R-18 を含む");
  return allowed.length ? `許可中：${allowed.join("、")}` : "すべて制限中（AI エージェントは何も実行できません）";
}

export function samePermissions(a: McpPermissions, b: McpPermissions): boolean {
  return (
    a.allowLibrary === b.allowLibrary &&
    a.allowFiles === b.allowFiles &&
    a.allowUnityProject === b.allowUnityProject &&
    a.download === b.download &&
    a.allowUnityImport === b.allowUnityImport &&
    a.includeAdult === b.includeAdult
  );
}
