/**
 * 「プロジェクト同期」の詳細進捗（`project-sync-progress`）の状態管理と表示用の変換。
 */

export interface ProjectSyncProgressEvent {
  operation: string;
  project: string | null;
  stage: string;
  message: string;
  current: number;
  total: number | null;
  bytes_done: number | null;
  bytes_total: number | null;
  percent: number | null;
  background: boolean;
  done: boolean;
  error: string | null;
  label: string;
  detail: string;
}

export type ProjectSyncProgressMap = Record<string, ProjectSyncProgressEvent>;

/** パスの区切り文字・末尾スラッシュ・Windows の大文字小文字を揃えて比較用のキーにする。 */
export function normalizeProgressPath(path: string | null | undefined): string {
  const trimmed = (path ?? "").trim();
  if (!trimmed) return "";
  let slash = trimmed.replace(/\\/g, "/");
  while (slash.length > 1 && slash.endsWith("/")) {
    if (/^[a-zA-Z]:\/$/.test(slash)) break;
    slash = slash.slice(0, -1);
  }
  return slash.toLowerCase();
}

export function progressEntryKey(
  item: Pick<ProjectSyncProgressEvent, "operation" | "project" | "background">,
): string {
  const scope = item.background ? "bg" : "fg";
  const proj = normalizeProgressPath(item.project) || "_";
  return `${scope}:${item.operation}:${proj}`;
}

export function applyProjectSyncProgress(
  map: ProjectSyncProgressMap,
  event: ProjectSyncProgressEvent,
): ProjectSyncProgressMap {
  const key = progressEntryKey(event);
  if (event.done) {
    if (!(key in map)) return map;
    const next = { ...map };
    delete next[key];
    return next;
  }
  return { ...map, [key]: event };
}

export function seedProjectSyncProgress(events: ProjectSyncProgressEvent[]): ProjectSyncProgressMap {
  let next: ProjectSyncProgressMap = {};
  for (const event of events) {
    next = applyProjectSyncProgress(next, event);
  }
  return next;
}

function sameProjectPath(
  eventProject: string | null,
  path: string,
  normalizedPath?: string | null,
): boolean {
  const candidate = normalizeProgressPath(eventProject);
  if (!candidate) return false;
  const targets = [normalizeProgressPath(path), normalizeProgressPath(normalizedPath)].filter(Boolean);
  return targets.includes(candidate);
}

/** 行（プロジェクト 1 件）に紐づく前面進捗と背景の自動同期進捗を返す。 */
export function progressForRow(
  map: ProjectSyncProgressMap,
  path: string,
  normalizedPath?: string | null,
): {
  foreground: ProjectSyncProgressEvent | null;
  background: ProjectSyncProgressEvent | null;
} {
  let foreground: ProjectSyncProgressEvent | null = null;
  let background: ProjectSyncProgressEvent | null = null;
  for (const entry of Object.values(map)) {
    if (entry.done || !sameProjectPath(entry.project, path, normalizedPath)) continue;
    if (entry.background) {
      if (!background) background = entry;
    } else if (!foreground) {
      foreground = entry;
    }
  }
  return { foreground, background };
}

/** 操作名（と任意でパス）に合う進行中の前面イベントを返す。 */
export function progressForOperation(
  map: ProjectSyncProgressMap,
  operation: string,
  path?: string | null,
): ProjectSyncProgressEvent | null {
  const wantedPath = normalizeProgressPath(path);
  let fallback: ProjectSyncProgressEvent | null = null;
  for (const entry of Object.values(map)) {
    if (entry.done || entry.background || entry.operation !== operation) continue;
    if (wantedPath && sameProjectPath(entry.project, wantedPath)) {
      return entry;
    }
    if (!wantedPath && !fallback) {
      fallback = entry;
    }
  }
  return fallback;
}

export function formatProgressLine(
  event: ProjectSyncProgressEvent | null | undefined,
  fallback: string,
): string {
  if (!event) return fallback;
  return event.detail ? `${event.label} — ${event.detail}` : event.label || fallback;
}

export function progressTrackProps(
  event: ProjectSyncProgressEvent | null | undefined,
  fallbackLabel: string,
): { current: number; total: number; label: string } {
  const label = event ? formatProgressLine(event, fallbackLabel) : fallbackLabel;
  if (!event) {
    return { current: 0, total: 0, label };
  }
  if (event.done) {
    return event.error
      ? { current: 0, total: 1, label }
      : { current: 100, total: 100, label };
  }
  if (typeof event.percent === "number" && Number.isFinite(event.percent)) {
    return {
      current: Math.min(100, Math.max(0, Math.round(event.percent))),
      total: 100,
      label,
    };
  }
  if (typeof event.total === "number" && event.total > 0) {
    return {
      current: Math.min(event.total, Math.max(0, event.current)),
      total: event.total,
      label,
    };
  }
  return { current: 0, total: 0, label };
}
