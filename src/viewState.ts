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

/** スクロール位置を戻す相手（画面の本文の要素）。テストでは同じ形の物を渡す。 */
export interface ScrollPane {
  scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
}

/**
 * 保存したスクロール位置へ戻す。戻した直後は一覧のデータがまだ届かずページが短いことがあるので、
 * スクロールできる高さが足りるまで（最大 `timeoutMs`）待って当て直す。足りないまま時間が来たら、
 * いま行ける一番下で止める。戻し終えたら（止めたときも）`onSettled` を 1 回だけ呼ぶ。
 * 返り値は途中でやめる関数（利用者がスクロールした・別の画面へ移ったとき）。
 */
export function restoreScrollTop(
  pane: ScrollPane,
  target: number,
  { timeoutMs = 2000, intervalMs = 50, onSettled }: { timeoutMs?: number; intervalMs?: number; onSettled?: () => void } = {},
): () => void {
  const started = Date.now();
  let done = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  const finish = () => {
    if (done) return;
    done = true;
    if (timer !== null) clearInterval(timer);
    onSettled?.();
  };
  const apply = () => {
    if (done) return;
    const reachable = Math.max(0, pane.scrollHeight - pane.clientHeight);
    pane.scrollTop = Math.min(target, reachable);
    if (reachable >= target || Date.now() - started >= timeoutMs) finish();
  };
  apply();
  if (!done) timer = setInterval(apply, intervalMs);
  return finish;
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
