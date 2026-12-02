/**
 * セッション内の画面状態（絞り込み・表示切替・スクロール位置）を保持する。
 * アプリを終了すると消える。設定の永続化（DB）には入れない一時的な表示状態用。
 */

const PREFIX = "vrclibman.viewState.";
const memory = new Map<string, unknown>();
const scrollMemory = new Map<string, number>();

export function readViewState<T>(key: string, fallback: T): T {
  if (memory.has(key)) return memory.get(key) as T;
  try {
    const raw = window.sessionStorage.getItem(PREFIX + key);
    if (raw !== null) {
      const parsed = JSON.parse(raw) as T;
      memory.set(key, parsed);
      return parsed;
    }
  } catch {
    // sessionStorage unavailable (tests / restricted WebView)
  }
  return fallback;
}

export function writeViewState<T>(key: string, value: T): void {
  memory.set(key, value);
  try {
    window.sessionStorage.setItem(PREFIX + key, JSON.stringify(value));
  } catch {
    // ignore storage quota / restricted environment
  }
}

export function readScrollTop(routeKey: string): number {
  return scrollMemory.get(routeKey) ?? 0;
}

export function writeScrollTop(routeKey: string, top: number): void {
  scrollMemory.set(routeKey, Math.max(0, Math.round(top)));
}

export function clearViewState(): void {
  memory.clear();
  scrollMemory.clear();
  try {
    for (let i = window.sessionStorage.length - 1; i >= 0; i--) {
      const key = window.sessionStorage.key(i);
      if (key && key.startsWith(PREFIX)) window.sessionStorage.removeItem(key);
    }
  } catch {
    // ignore
  }
}
