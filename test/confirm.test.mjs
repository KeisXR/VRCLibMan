import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createServer } from "vite";

function sources(dir = "src") {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name).split("\\").join("/");
    if (entry.isDirectory()) return sources(path);
    return /\.(ts|tsx)$/.test(entry.name) ? [path] : [];
  });
}

// 行頭のコメント（説明文）だけを除いた行。
function codeLines(path) {
  return readFileSync(path, "utf8")
    .split(/\r?\n/)
    .map((text, index) => ({ text, line: index + 1 }))
    .filter(({ text }) => !/^\s*(\/\/|\/?\*)/.test(text));
}

test("no screen calls window.confirm directly; the dialog plugin makes it return a Promise", () => {
  const found = [];
  for (const path of sources()) {
    if (path === "src/confirm.ts") continue;
    for (const { text, line } of codeLines(path)) {
      if (/(window|globalThis|self)\s*(\.\s*confirm|\[\s*["'`]confirm["'`]\s*\])/.test(text)) found.push(`${path}:${line}`);
    }
  }
  assert.deepEqual(found, [], "use `await confirmAction(...)` from src/confirm.ts");
});

test("a bare confirm(...) is only ever a function the file declares itself", () => {
  // `confirm("...")` と書いても同じ差し替え後の関数が呼ばれる。自分で宣言した confirm（関数か引数）だけを許す。
  const found = [];
  for (const path of sources()) {
    if (path === "src/confirm.ts") continue;
    const lines = codeLines(path);
    const declares = lines.some(({ text }) => /function\s+confirm\s*\(|[(,]\s*confirm\s*[:,)=]|^\s*confirm\s*:/.test(text));
    if (declares) continue;
    for (const { text, line } of lines) {
      if (/(^|[^.\w$])confirm\s*\(/.test(text)) found.push(`${path}:${line}`);
    }
  }
  assert.deepEqual(found, [], "this calls the global confirm; use `await confirmAction(...)`");
});

test("every confirmAction call waits for the answer", () => {
  const found = [];
  for (const path of sources()) {
    if (path === "src/confirm.ts") continue;
    for (const { text, line } of codeLines(path)) {
      for (const match of text.matchAll(/confirmAction\s*\(/g)) {
        if (!/await\s*$/.test(text.slice(0, match.index))) found.push(`${path}:${line}`);
      }
    }
  }
  assert.deepEqual(found, [], "a Promise is truthy, so `!confirmAction(...)` never stops");
});

test("confirmAction returns the answer from both the app's async dialog and the browser's sync one", async () => {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  const saved = globalThis.window;
  try {
    const { confirmAction } = await server.ssrLoadModule("/src/confirm.ts");
    const asked = [];
    const answer = (value) => (message) => { asked.push(message); return value; };

    // tauri-plugin-dialog の差し替え: async function(e){ return "Ok" === await invoke(...) }
    globalThis.window = { confirm: answer(Promise.resolve(false)) };
    assert.equal(Boolean(window.confirm("x")), true, "the old `!window.confirm()` check let this through");
    assert.equal(await confirmAction("消しますか？"), false, "cancel in the OS dialog stops the action");
    globalThis.window = { confirm: answer(Promise.resolve(true)) };
    assert.equal(await confirmAction("消しますか？"), true);

    // 見本（npm run dev）のブラウザ: 同期の confirm
    globalThis.window = { confirm: answer(false) };
    assert.equal(await confirmAction("消しますか？"), false);
    globalThis.window = { confirm: answer(true) };
    assert.equal(await confirmAction("消しますか？"), true);

    // 答え以外の値（undefined など）は続けない
    globalThis.window = { confirm: answer(Promise.resolve(undefined)) };
    assert.equal(await confirmAction("消しますか？"), false);
    assert.ok(asked.every((message) => message === "x" || message === "消しますか？"));

    // ダイアログが出る前に同じ操作が 2 回届いても、確認は 1 枚だけ。2 つ目は続けない。
    asked.length = 0;
    let settle;
    globalThis.window = { confirm: answer(new Promise((resolve) => { settle = resolve; })) };
    const first = confirmAction("消しますか？");
    const second = confirmAction("消しますか？");
    assert.equal(await second, false, "the second request does not proceed");
    assert.equal(asked.length, 1, "only one dialog is opened");
    settle(true);
    assert.equal(await first, true, "the first request still gets its answer");
    globalThis.window = { confirm: answer(Promise.resolve(true)) };
    assert.equal(await confirmAction("消しますか？"), true, "a later confirmation works again");

    // ダイアログを出せなかったときも、次の確認を止めたままにしない。
    globalThis.window = { confirm: () => Promise.reject(new Error("dialog failed")) };
    await assert.rejects(confirmAction("消しますか？"), /dialog failed/);
    globalThis.window = { confirm: answer(Promise.resolve(true)) };
    assert.equal(await confirmAction("消しますか？"), true);
  } finally {
    globalThis.window = saved;
    await server.close();
  }
});
