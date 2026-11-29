let asking = false;

/**
 * 確認のダイアログを出し、本人の答えを待つ。続けてよいときだけ true。
 *
 * アプリでは `tauri-plugin-dialog` が `window.confirm` を OS のダイアログに差し替えていて、戻り値は
 * 答えの Promise になる。`if (!window.confirm(...)) return;` は Promise を真とみなして素通りし、
 * キャンセルしても処理が進んでいた。確認は必ずこの関数を await して使う。
 * 見本（`npm run dev`）ではブラウザの同期の `confirm` がそのまま答えを返す。どちらでも同じに扱う。
 *
 * 確認が開いている間に届いた 2 つ目は、ダイアログを出さずに「続けない」と答える。ダイアログが出るまでの
 * わずかな間に同じボタンが 2 回押されると、確認が 2 枚重なり、両方に OK で処理が 2 回走るため。
 */
export async function confirmAction(message: string): Promise<boolean> {
  if (asking) return false;
  asking = true;
  try {
    const answer: unknown = await (window.confirm(message) as unknown);
    return answer === true;
  } finally {
    asking = false;
  }
}
