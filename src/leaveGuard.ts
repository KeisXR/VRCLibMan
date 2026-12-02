/**
 * 画面を離れる前の確認（未保存の下書きがある間だけ登録する）。
 *
 * 画面の移動はリンクだけでなく、サイドバー検索欄への入力・戻る／進む・通知のボタン・拡張からの移動など、
 * どれも `location.hash` の書き換えで起きる。そこで App の hash 切り替えの層（`installHashGate`）で
 * すべての `hashchange` を受け、確認が済むまで画面を切り替えない。取り消したら hash を元に戻し、
 * 表示中の画面と下書きをそのまま残す。
 */
export type LeaveGuard = (nextHash: string) => Promise<boolean> | boolean;

let current: LeaveGuard | null = null;

/** 確認を登録する。戻り値を呼ぶと、その確認がまだ登録中なら外す。 */
export function setLeaveGuard(guard: LeaveGuard | null): () => void {
  current = guard;
  return () => {
    if (current === guard) current = null;
  };
}

/** `installHashGate` が使う窓の一部（テストでは偽物を渡す）。 */
export interface HashGateWindow {
  location: { hash: string };
  history: { replaceState: (data: unknown, unused: string, url?: string) => void };
  addEventListener: (type: "hashchange", listener: () => void) => void;
  removeEventListener: (type: "hashchange", listener: () => void) => void;
}

/**
 * `hashchange` を受けて、確認が通った hash だけを `commit` に渡す。
 * 確認中・取り消し時は `history.replaceState` で元の hash に戻す（`hashchange` は起きない）。
 * 確認が通ったら改めて hash を入れ、そのときは確認を繰り返さない。
 */
export function installHashGate(win: HashGateWindow, commit: (hash: string) => void): () => void {
  let committed = win.location.hash;
  let allowed: string | null = null;
  let asking = false;
  const onHash = () => {
    const next = win.location.hash;
    if (next === committed) return;
    const guard = current;
    if (!guard || allowed === next) {
      allowed = null;
      committed = next;
      commit(next);
      return;
    }
    win.history.replaceState(null, "", committed || "#");
    if (asking) return;
    asking = true;
    void Promise.resolve()
      .then(() => guard(next))
      .catch(() => false)
      .then((ok) => {
        asking = false;
        if (!ok) return;
        allowed = next;
        win.location.hash = next;
      });
  };
  win.addEventListener("hashchange", onHash);
  return () => win.removeEventListener("hashchange", onHash);
}
