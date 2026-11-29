/**
 * 確認のダイアログを出し、本人の答えを待つ。続けてよいときだけ true。
 *
 * アプリでは `tauri-plugin-dialog` が `window.confirm` を OS のダイアログに差し替えていて、戻り値は
 * 答えの Promise になる。`if (!window.confirm(...)) return;` は Promise を真とみなして素通りし、
 * キャンセルしても処理が進んでいた。確認は必ずこの関数を await して使う。
 * 見本（`npm run dev`）ではブラウザの同期の `confirm` がそのまま答えを返す。どちらでも同じに扱う。
 */
export async function confirmAction(message: string): Promise<boolean> {
  const answer: unknown = await (window.confirm(message) as unknown);
  return answer === true;
}
