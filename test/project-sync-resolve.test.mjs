import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseHTML } from "linkedom";
import { createServer } from "vite";

// 「プロジェクト同期」の競合の解決・復帰・履歴から戻す（段階 4、docs/project-sync.md）。
// 値はすべて架空のもの（forgejo.example.test / alice / MyWorld / pc-a / pc-b）。同期エンジンの画面の
// テスト（vcc-git-sync の apps/desktop/ui/app.test.cjs）のうち、競合と復帰に当てはまるものを写している。

const delay = () => new Promise((resolve) => setTimeout(resolve, 10));

function setupDom(url = "http://127.0.0.1:1420/#/project-sync") {
  const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  window.location = new URL(url);
  window.history = { replaceState: (_state, _title, next) => { if (next) window.location.hash = next; } };
  window.confirm = () => true;
  for (const name of ["window", "document", "location", "HTMLElement", "HTMLInputElement", "HTMLTextAreaElement", "Event", "CustomEvent", "EventTarget"]) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: window[name] });
  }
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { userAgent: "test" } });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  return window;
}

const ROOT = "C:\\Example\\UnityProjects";
const SANDBOX = "C:\\Example\\vcc-git-sync-projects";

function row(name, folder, overrides = {}) {
  const path = `${folder}\\${name}`;
  return {
    path, normalized_path: path.toLowerCase(), name, source: "alcom", source_label: "ALCOM", registration: "enabled",
    list_label: "同期オン", enabled: true, stored: true, stored_enabled: true, switch_enabled: false, switch_reason: "",
    can_disable: true, can_remove: false, sandbox: false, real_project: true, in_place: false, repo_ready: true,
    folder_exists: true, record_only: false, remote: null, project_id: null, onboard: "", unpushed: 0,
    release_pending: false, can_relocate: false, ...overrides,
  };
}

function registry(projects) {
  return {
    config_path: "", vcc_root: "", message: "", used_source: null, warnings: [], projects,
    tray: { label: "", detail: "", enabled_count: 0 }, config_readable: true, config_writable: true,
  };
}

function status(path, name, state, overrides = {}) {
  return {
    path, name, state, phase: "", message: "", dirty: false, unity_running: false, unity_source: "",
    unity_process_check: "ok", last_run: null, last_ok: null, ...overrides,
  };
}

function snapshot(projects, notices = []) {
  return { projects, notices, label: "同期オン 1 件", detail: "", running: true, startError: null };
}

function side(host, kind, commit) {
  return { host, kind, commit, message: `auto: ${host}`, committed_at: "2026-12-01T09:20:00+09:00", mtime: null, size: 2048, lfs: false };
}

function conflictView(overrides = {}) {
  return {
    phase: "paused-conflict", branch: "conflict/pc-b-20261201", conflict_count: 2, message: "競合として退避しました。",
    files: [
      { path: "Assets/Scenes/Main.unity", conflict: true, local: side("pc-b", "変更", "4f2c9a1e77"), remote: side("pc-a", "変更", "9b81d0c3aa"), default_take: null },
      { path: "Assets/note.txt", conflict: true, local: side("pc-b", "変更", "4f2c9a1e77"), remote: side("pc-a", "削除", "9b81d0c3aa"), default_take: null },
      { path: "Assets/Prefabs/Door.prefab", conflict: false, local: null, remote: side("pc-a", "追加", "9b81d0c3aa"), default_take: "remote" },
    ],
    ...overrides,
  };
}

function entry(id, time, overrides = {}) {
  return {
    id, short_id: id.slice(0, 7), committed_at: "", time, committed_utc: "", host: "pc-a", kind: "auto", restored_from: null,
    message: `auto: pc-a ${time}`, added: 0, modified: 1, deleted: 0, files: [{ path: "Assets/note.txt", kind: "変更" }],
    more_files: 0, sent: true, current: false, ...overrides,
  };
}

const HEAD = "20177a5c0000000000000000000000000000beef";
const FIRST = "ca6f5e6d0000000000000000000000000000cafe";

function plan(target, paths = [], overrides = {}) {
  const whole = paths.length === 0;
  const changes = whole
    ? [
      { path: "Assets/Prefabs/cube.prefab", change: "増える" },
      { path: "Assets/Prefabs/cube.prefab.meta", change: "増える" },
      { path: "Assets/note.txt", change: "変わる" },
    ]
    : [{ path: "Assets/Prefabs/cube.prefab", change: "増える" }, { path: "Assets/Prefabs/cube.prefab.meta", change: "増える" }];
  return {
    target: entry(target, "2026-12-02 08:44", { host: "pc-a" }), head: HEAD, whole, paths,
    selected: whole ? [] : ["Assets/Prefabs/cube.prefab", "Assets/Prefabs/cube.prefab.meta"],
    changes, appear: 2, disappear: 0, change: whole ? 1 : 0, uncommitted: [], blocking: [],
    notes: ["Library などの追跡していないフォルダは変えません。戻した結果は新しい記録として残り、戻す前の時点にもあとで戻せます。"],
    ...overrides,
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

/** Renders the tab's project part with a stubbed api. Returns helpers and the call log. */
async function mount(t, stubs, focus = null) {
  const window = setupDom();
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { api } = await server.ssrLoadModule("/src/api.ts");
  const { ProjectSyncWorkspace } = await server.ssrLoadModule("/src/components/projectSync/ProjectSyncWorkspace.tsx");
  const calls = [];
  const log = (name, fn) => async (...args) => { calls.push([name, ...args]); return fn(...args); };
  const defaults = {
    projectSyncProjects: () => registry([]),
    projectSyncSyncStatus: () => snapshot([]),
    projectSyncSettings: () => ({ debounce_seconds: 20, pull_interval_seconds: 600, retry_seconds: 60, server_url: "", username: "", clone_root: "", unity_path: "", plain_http_allowed: [] }),
  };
  for (const [name, fn] of Object.entries({ ...defaults, ...stubs })) api[name] = log(name, fn);
  api.onProjectSyncNotice = () => () => {};
  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => { root.render(null); });
    await server.close();
  });
  await act(async () => root.render(createElement(ProjectSyncWorkspace, { focus })));
  const wait = async (check, what = "") => {
    for (let i = 0; i < 300; i++) {
      if (await check()) return;
      await act(delay);
    }
    assert.fail(`DOM did not settle ${what}: ${document.body.textContent.slice(0, 600)}`);
  };
  const click = async (node) => {
    assert.ok(node, "click target exists");
    assert.ok(!node.disabled, "click target is enabled");
    await act(async () => {
      node.dispatchEvent(new window.Event("click", { bubbles: true }));
      await delay();
    });
  };
  const check = async (node) => {
    await act(async () => {
      node.checked = !node.checked;
      const propsKey = Object.keys(node).find((name) => name.startsWith("__reactProps$"));
      node[propsKey].onChange({ target: node, currentTarget: node });
      await delay();
    });
  };
  const typeInto = async (node, value) => {
    await act(async () => {
      node.value = value;
      const propsKey = Object.keys(node).find((name) => name.startsWith("__reactProps$"));
      node[propsKey].onChange({ target: node, currentTarget: node });
      await delay();
    });
  };
  const rowOf = (name) => [...document.querySelectorAll(".project-sync-row")].find((node) => node.querySelector("strong")?.textContent === name);
  const button = (scope, label) => [...scope.querySelectorAll("button")].find((node) => node.textContent.trim() === label);
  const count = (name) => calls.filter((call) => call[0] === name).length;
  const text = (selector) => document.querySelector(selector)?.textContent ?? "";
  return { window, act, api, calls, wait, click, check, typeInto, rowOf, button, count, text };
}

// ---- 競合の解決 ----

test("the conflict screen shows both sides, fills one-sided files, and needs a choice for the rest", async (t) => {
  const shared = row("SharedWorld", SANDBOX, { sandbox: true });
  const work = deferred();
  let asked = "";
  const a = await mount(t, {
    projectSyncProjects: () => registry([shared]),
    projectSyncSyncStatus: () => snapshot([status(shared.path, "SharedWorld", "paused-conflict")]),
    projectSyncConflictView: () => conflictView(),
    projectSyncConflictApply: () => work.promise,
  });
  a.window.confirm = (message) => { asked = message; return true; };
  await a.wait(() => a.rowOf("SharedWorld") && a.button(a.rowOf("SharedWorld"), "競合を解決する…"), "for the row");
  await a.click(a.button(a.rowOf("SharedWorld"), "競合を解決する…"));
  await a.wait(() => document.querySelector("#project-sync-conflict-body li"), "for the view");
  assert.deepEqual(a.calls.find((call) => call[0] === "projectSyncConflictView"), ["projectSyncConflictView", shared.path]);
  assert.match(a.text("#project-sync-conflict-title"), /競合の解決：SharedWorld/);
  assert.match(a.text("#project-sync-conflict"), /採用しない側も退避ブランチと履歴に残ります。ファイルの中身は混ぜません。/);
  const files = [...document.querySelectorAll("#project-sync-conflict-body > li")];
  assert.equal(files.length, 3);
  assert.match(files[0].textContent, /このPC：pc-b/);
  assert.match(files[0].textContent, /相手：pc-a/);
  assert.match(files[0].textContent, /コミット 4f2c9a1e/);
  assert.match(files[2].textContent, /このPC：変更なし/);
  assert.match(files[2].textContent, /採用：相手の変更を反映/);
  assert.equal(files[2].querySelectorAll("input").length, 0, "a one-sided file needs no choice");

  // Apply waits for every undecided file.
  const apply = document.querySelector("#project-sync-conflict-apply");
  assert.ok(apply.disabled);
  assert.match(a.text("#project-sync-conflict-undecided"), /まだ選んでいないファイルが 2 件あります/);
  await a.check(files[0].querySelector('input[value="local"]'));
  assert.ok(document.querySelector("#project-sync-conflict-apply").disabled);
  await a.check(files[1].querySelector('input[value="remote"]'));
  assert.ok(!document.querySelector("#project-sync-conflict-apply").disabled);
  assert.equal(document.querySelector("#project-sync-conflict-undecided"), null);

  await a.click(document.querySelector("#project-sync-conflict-apply"));
  await a.wait(() => a.count("projectSyncConflictApply") === 1, "for the apply");
  assert.match(asked, /「SharedWorld」の競合を、選んだ内容で確定します（このPCを採用 1 件・相手を採用 1 件・片方だけの変更 1 件はそのまま反映）/);
  assert.match(asked, /退避ブランチ（conflict\/pc-b-20261201）と履歴に残ります/);
  // Only the user's choices are sent; the one-sided file uses the engine's default.
  assert.deepEqual(a.calls.find((call) => call[0] === "projectSyncConflictApply"), ["projectSyncConflictApply", shared.path, [
    { path: "Assets/Scenes/Main.unity", take: "local" },
    { path: "Assets/note.txt", take: "remote" },
  ]]);
  assert.equal(document.querySelector("#project-sync-conflict").getAttribute("aria-busy"), "true");
  assert.match(a.text("#project-sync-conflict-progress"), /適用しています/);
  assert.ok([...document.querySelectorAll("#project-sync-conflict button, #project-sync-conflict input")].every((node) => node.disabled));
  assert.ok([...document.querySelectorAll(".project-sync-row button")].every((node) => node.disabled), "other rows wait");
  // A second press does nothing.
  await a.act(async () => { document.querySelector("#project-sync-conflict-apply").dispatchEvent(new a.window.Event("click", { bubbles: true })); await delay(); });
  assert.equal(a.count("projectSyncConflictApply"), 1);
  work.resolve({ phase: "synced", pushed: true, messages: [] });
  await a.wait(() => !document.querySelector("#project-sync-conflict"), "for the panel to close");
  assert.match(a.text("#project-sync-message"), /選んだ内容で確定し、送信しました。/);
});

test("all on one side picks every conflicting file; a declined confirmation sends nothing", async (t) => {
  const shared = row("SharedWorld", SANDBOX);
  const a = await mount(t, {
    projectSyncProjects: () => registry([shared]),
    projectSyncSyncStatus: () => snapshot([status(shared.path, "SharedWorld", "paused-conflict")]),
    projectSyncConflictView: () => conflictView(),
    projectSyncConflictApply: () => assert.fail("not sent"),
  });
  a.window.confirm = () => false;
  await a.wait(() => a.rowOf("SharedWorld") && a.button(a.rowOf("SharedWorld"), "競合を解決する…"), "for the row");
  await a.click(a.button(a.rowOf("SharedWorld"), "競合を解決する…"));
  await a.wait(() => document.querySelector("#project-sync-conflict-all-remote") && !document.querySelector("#project-sync-conflict-all-remote").disabled, "for the view");
  await a.click(document.querySelector("#project-sync-conflict-all-remote"));
  const checked = [...document.querySelectorAll("#project-sync-conflict-body input")].filter((node) => node.checked).map((node) => node.value);
  assert.deepEqual(checked, ["remote", "remote"]);
  await a.click(document.querySelector("#project-sync-conflict-apply"));
  await a.act(delay);
  assert.equal(a.count("projectSyncConflictApply"), 0);
  assert.ok(document.querySelector("#project-sync-conflict"), "the screen stays open");
});

test("a failed or locked apply keeps the choices and permits a retry", async (t) => {
  const shared = row("SharedWorld", SANDBOX);
  let reply = () => Promise.reject(new Error("offline"));
  const a = await mount(t, {
    projectSyncProjects: () => registry([shared]),
    projectSyncSyncStatus: () => snapshot([status(shared.path, "SharedWorld", "paused-conflict")]),
    projectSyncConflictView: () => conflictView({ conflict_count: 1, files: conflictView().files.slice(0, 1) }),
    projectSyncConflictApply: () => reply(),
  });
  await a.wait(() => a.rowOf("SharedWorld") && a.button(a.rowOf("SharedWorld"), "競合を解決する…"), "for the row");
  await a.click(a.button(a.rowOf("SharedWorld"), "競合を解決する…"));
  await a.wait(() => document.querySelector("#project-sync-conflict-all-local") && !document.querySelector("#project-sync-conflict-all-local").disabled, "for the view");
  await a.click(document.querySelector("#project-sync-conflict-all-local"));
  await a.click(document.querySelector("#project-sync-conflict-apply"));
  await a.wait(() => a.text("#project-sync-message").includes("offline"), "for the error");
  assert.ok(document.querySelector("#project-sync-conflict"));
  assert.deepEqual([...document.querySelectorAll("#project-sync-conflict-body input")].filter((node) => node.checked).map((node) => node.value), ["local"]);
  reply = () => ({ phase: "locked", messages: ["pc-a が編集中です"] });
  await a.click(document.querySelector("#project-sync-conflict-apply"));
  await a.wait(() => a.text("#project-sync-message").includes("適用は完了していません（locked）。pc-a が編集中です"), "for the locked reply");
  assert.ok(document.querySelector("#project-sync-conflict"));
  reply = () => ({ phase: "pending-push", pushed: false, messages: ["つながったら送ります。"] });
  await a.click(document.querySelector("#project-sync-conflict-apply"));
  await a.wait(() => !document.querySelector("#project-sync-conflict"), "for the panel to close");
  assert.match(a.text("#project-sync-message"), /確定しました（pending-push）。つながったら送ります。/);
  assert.equal(a.count("projectSyncConflictApply"), 3);
});

test("opening the conflict screen says it is loading; an unreadable one shows the engine's error", async (t) => {
  const shared = row("SharedWorld", SANDBOX);
  const view = deferred();
  let reply = () => view.promise;
  const a = await mount(t, {
    projectSyncProjects: () => registry([shared]),
    projectSyncSyncStatus: () => snapshot([status(shared.path, "SharedWorld", "paused-conflict")]),
    projectSyncConflictView: () => reply(),
  });
  await a.wait(() => a.rowOf("SharedWorld") && a.button(a.rowOf("SharedWorld"), "競合を解決する…"), "for the row");
  await a.click(a.button(a.rowOf("SharedWorld"), "競合を解決する…"));
  assert.match(a.text("#project-sync-conflict-progress"), /競合の内容を読み込んでいます。数秒かかることがあります/);
  assert.ok(document.querySelector("#project-sync-conflict-apply").disabled);
  view.resolve(conflictView());
  await a.wait(() => document.querySelector("#project-sync-conflict-body li"), "for the view");
  assert.doesNotMatch(a.text("#project-sync-conflict-progress"), /読み込んでいます/);
  await a.click(document.querySelector("#project-sync-conflict-close"));
  reply = () => Promise.reject("このプロジェクトは同期がオンになっていません");
  await a.click(a.button(a.rowOf("SharedWorld"), "競合を解決する…"));
  await a.wait(() => a.text("#project-sync-message").includes("このプロジェクトは同期がオンになっていません"), "for the error");
  assert.equal(document.querySelector("#project-sync-conflict"), null);
});

test("a conflict notice's row opens on its conflict screen", async (t) => {
  const shared = row("SharedWorld", SANDBOX);
  const a = await mount(t, {
    projectSyncProjects: () => registry([shared]),
    projectSyncSyncStatus: () => snapshot([status(shared.path, "SharedWorld", "paused-conflict")], [
      { id: 3, project: "SharedWorld", kind: "conflict", title: "競合しました", message: "pc-a と同じファイルを変更していました。", at: "2026-12-01T09:31:00Z" },
    ]),
    projectSyncConflictView: () => conflictView(),
  }, shared.path);
  await a.wait(() => document.querySelector("#project-sync-conflict-body li"), "for the conflict screen");
  assert.equal(a.count("projectSyncConflictView"), 1);
  assert.match(a.text("#project-sync-notices"), /この行を表示（競合の解決）/);
});

// ---- 同期の途中で Unity が開かれたときの復帰 ----

test("the recovery shows both choices and the changes; Unity open is refused and the screen stays", async (t) => {
  const world = row("MyWorld", ROOT);
  const work = deferred();
  let reply = () => Promise.reject("Unity が開いています。Unity を閉じてから、もう一度押してください。");
  const asked = [];
  const a = await mount(t, {
    projectSyncProjects: () => registry([world]),
    projectSyncSyncStatus: () => snapshot([status(world.path, "MyWorld", "paused-open-unsynced")]),
    projectSyncRecoverView: () => ({ open_unsynced: true, unity_open: true, preview: "", changes: ["?? Assets/new.txt"], more_changes: 2 }),
    projectSyncRecoverOpen: () => reply(),
  });
  a.window.confirm = (message) => { asked.push(message); return true; };
  await a.wait(() => a.rowOf("MyWorld") && a.button(a.rowOf("MyWorld"), "復帰の操作を選ぶ…"), "for the row");
  assert.match(a.rowOf("MyWorld").textContent, /Unity を閉じてから「復帰の操作を選ぶ」で/);
  assert.equal(a.button(a.rowOf("MyWorld"), "同期してから Unity を開く"), undefined);
  await a.click(a.button(a.rowOf("MyWorld"), "復帰の操作を選ぶ…"));
  await a.wait(() => document.querySelector("#project-sync-recover-unity-open"), "for the view");
  assert.match(a.text("#project-sync-recover-title"), /同期の途中で Unity が開かれました：MyWorld/);
  const body = a.text("#project-sync-recover-body");
  assert.match(body, /\?\? Assets\/new\.txt/);
  assert.match(body, /ほか 2 件/);
  assert.match(body, /Unity が開いています。閉じてから選んでください/);
  assert.ok(document.querySelector("#project-sync-recover-retry"));
  assert.ok(document.querySelector("#project-sync-recover-record"));
  assert.match(a.text("#project-sync-recover"), /同期をやり直す：途中だった LFS の取得とパッケージの復元をやり直します/);
  assert.match(a.text("#project-sync-recover"), /この状態を記録する：いまのフォルダの内容を、このPCの変更として記録（commit）します/);

  // Refused while Unity is open: the screen stays, says why, and can be pressed again.
  await a.click(document.querySelector("#project-sync-recover-retry"));
  await a.wait(() => a.text("#project-sync-message").includes("Unity を閉じてから"), "for the refusal");
  assert.ok(document.querySelector("#project-sync-recover"));
  assert.equal(document.querySelector("#project-sync-recover-retry").disabled, false);
  assert.match(asked[0], /「MyWorld」の同期をやり直します/);

  // One choice runs once; the others wait.
  reply = () => work.promise;
  await a.click(document.querySelector("#project-sync-recover-record"));
  await a.wait(() => a.count("projectSyncRecoverOpen") === 2, "for the record");
  assert.match(asked[1], /「MyWorld」のいまのフォルダの内容を、このPCの変更として記録（commit）します（3 件）/);
  assert.equal(document.querySelector("#project-sync-recover").getAttribute("aria-busy"), "true");
  assert.ok(["#project-sync-recover-retry", "#project-sync-recover-record", "#project-sync-recover-close"].every((id) => document.querySelector(id).disabled));
  assert.match(a.text("#project-sync-recover-progress"), /記録しています/);
  assert.deepEqual(a.calls.filter((call) => call[0] === "projectSyncRecoverOpen")[1], ["projectSyncRecoverOpen", world.path, "record"]);
  work.resolve({ phase: "pending-push", committed: true, messages: [] });
  await a.wait(() => !document.querySelector("#project-sync-recover"), "for the screen to close");
  assert.match(a.text("#project-sync-message"), /記録しました。自動同期に戻り/);
  assert.equal(a.count("projectSyncRecoverOpen"), 2);
});

test("a retry that is still interrupted keeps the recovery screen; one that finished closes it", async (t) => {
  const world = row("MyWorld", ROOT);
  let reply = { phase: "open-unsynced", messages: ["同期の途中で Unity が開かれました。"] };
  const a = await mount(t, {
    projectSyncProjects: () => registry([world]),
    projectSyncSyncStatus: () => snapshot([status(world.path, "MyWorld", "paused-open-unsynced")]),
    projectSyncRecoverView: () => ({ open_unsynced: true, unity_open: false, preview: "", changes: [], more_changes: 0 }),
    projectSyncRecoverOpen: () => reply,
  });
  await a.wait(() => a.rowOf("MyWorld") && a.button(a.rowOf("MyWorld"), "復帰の操作を選ぶ…"), "for the row");
  await a.click(a.button(a.rowOf("MyWorld"), "復帰の操作を選ぶ…"));
  await a.wait(() => a.text("#project-sync-recover-body").includes("未記録の変更はありません"), "for the view");
  await a.click(document.querySelector("#project-sync-recover-retry"));
  await a.wait(() => a.text("#project-sync-message").includes("復帰は完了していません"), "for the unfinished retry");
  assert.ok(document.querySelector("#project-sync-recover"));
  reply = { phase: "synced", messages: [] };
  await a.click(document.querySelector("#project-sync-recover-retry"));
  await a.wait(() => !document.querySelector("#project-sync-recover"), "for the screen to close");
  assert.match(a.text("#project-sync-message"), /最新になりました/);
});

test("a recovery that is no longer needed offers no choice", async (t) => {
  const world = row("MyWorld", ROOT);
  const a = await mount(t, {
    projectSyncProjects: () => registry([world]),
    projectSyncSyncStatus: () => snapshot([status(world.path, "MyWorld", "paused-open-unsynced")]),
    projectSyncRecoverView: () => ({ open_unsynced: false, unity_open: false, preview: "", changes: [], more_changes: 0 }),
  });
  await a.wait(() => a.rowOf("MyWorld") && a.button(a.rowOf("MyWorld"), "復帰の操作を選ぶ…"), "for the row");
  await a.click(a.button(a.rowOf("MyWorld"), "復帰の操作を選ぶ…"));
  await a.wait(() => a.text("#project-sync-recover-body").includes("復帰が必要な状態ではなくなっています"), "for the view");
  assert.ok(document.querySelector("#project-sync-recover-retry").disabled);
  assert.ok(document.querySelector("#project-sync-recover-record").disabled);
});

// ---- 履歴と、過去の状態に戻す ----

test("the history pages by twenty with もっと読む and marks the current and unsent records", async (t) => {
  const world = row("MyWorld", ROOT);
  const pages = {
    0: { entries: [entry(HEAD, "2026-12-02 08:45", { current: true, sent: false })], skip: 0, limit: 20, next_skip: 20, head: HEAD, unsent: 1, behind: 2, messages: ["サーバーには、この PC がまだ取り込んでいない変更が 2 件あります（最後に確かめた時点）。一覧には入っていません。"] },
    20: { entries: [entry(FIRST, "2026-12-02 08:44", { kind: "restore", restored_from: "8635ce4aaaa", more_files: 12 })], skip: 20, limit: 20, next_skip: null, head: HEAD, unsent: 1, behind: 2, messages: [] },
  };
  const a = await mount(t, {
    projectSyncProjects: () => registry([world]),
    projectSyncSyncStatus: () => snapshot([status(world.path, "MyWorld", "idle")]),
    projectSyncHistory: (_path, skip) => pages[skip],
  });
  await a.wait(() => a.rowOf("MyWorld") && a.button(a.rowOf("MyWorld"), "履歴・過去に戻す…"), "for the row");
  await a.click(a.button(a.rowOf("MyWorld"), "履歴・過去に戻す…"));
  await a.wait(() => document.querySelector("#project-sync-history-list li[data-id]"), "for the first page");
  assert.deepEqual(a.calls.find((call) => call[0] === "projectSyncHistory"), ["projectSyncHistory", world.path, 0, 20]);
  const first = document.querySelector(`#project-sync-history-list li[data-id="${HEAD}"]`);
  assert.match(first.textContent, /20177a5  2026-12-02 08:45  pc-a  追加 0 \/ 変更 1 \/ 削除 0/);
  assert.match(first.textContent, /いまの状態/);
  assert.match(first.textContent, /未送信/);
  assert.equal(first.querySelector('[data-action="view"]'), null, "the current state is not compared with itself");
  assert.match(a.text("#project-sync-history"), /まだ取り込んでいない変更が 2 件あります/);
  assert.match(a.text("#project-sync-history-notes"), /新しい記録として一番上に積みます。履歴は書き換えない/);
  assert.match(a.text("#project-sync-history-notes"), /できないとき（オフライン、ほかの PC が使用中、競合で止まっている、Unity が開いている）は戻さずに/);
  assert.match(a.text("#project-sync-history-notes"), /Library などの追跡していないフォルダは変えません/);

  await a.click(document.querySelector("#project-sync-history-more"));
  await a.wait(() => document.querySelectorAll("#project-sync-history-list li[data-id]").length === 2, "for the second page");
  assert.deepEqual(a.calls.filter((call) => call[0] === "projectSyncHistory")[1], ["projectSyncHistory", world.path, 20, 20]);
  const second = document.querySelector(`#project-sync-history-list li[data-id="${FIRST}"]`);
  assert.match(second.textContent, /8635ce4 に戻した/);
  assert.match(second.textContent, /ほか 12 件/);
  assert.equal(document.querySelector("#project-sync-history-more"), null, "no more pages");
});

test("restoring needs the view first, names project, point and counts, and sends exactly what was viewed", async (t) => {
  const world = row("MyWorld", ROOT);
  const other = row("SharedWorld", SANDBOX);
  const work = deferred();
  const asked = [];
  let answer = false;
  const a = await mount(t, {
    projectSyncProjects: () => registry([world, other]),
    projectSyncSyncStatus: () => snapshot([status(world.path, "MyWorld", "idle"), status(other.path, "SharedWorld", "idle")]),
    projectSyncHistory: () => ({ entries: [entry(HEAD, "2026-12-02 08:45", { current: true }), entry(FIRST, "2026-12-02 08:44")], skip: 0, limit: 20, next_skip: null, head: HEAD, unsent: 0, behind: 0, messages: [] }),
    projectSyncRestoreView: (_path, target, paths) => plan(target, paths),
    projectSyncRestoreApply: () => work.promise,
  });
  a.window.confirm = (message) => { asked.push(message); return answer; };
  await a.wait(() => a.rowOf("MyWorld") && a.button(a.rowOf("MyWorld"), "履歴・過去に戻す…"), "for the row");
  await a.click(a.button(a.rowOf("MyWorld"), "履歴・過去に戻す…"));
  await a.wait(() => document.querySelector(`#project-sync-history-list li[data-id="${FIRST}"] [data-action="view"]`), "for the history");
  assert.equal(document.querySelector("#project-sync-restore-apply"), null, "no restore before a view");

  await a.click(document.querySelector(`#project-sync-history-list li[data-id="${FIRST}"] [data-action="view"]`));
  await a.wait(() => document.querySelector("#project-sync-restore-apply"), "for the view");
  assert.deepEqual(a.calls.find((call) => call[0] === "projectSyncRestoreView"), ["projectSyncRestoreView", world.path, FIRST, []]);
  assert.match(a.text("#project-sync-restore"), /戻す先：ca6f5e6  2026-12-02 08:44  pc-a/);
  assert.match(a.text("#project-sync-restore-range"), /範囲：プロジェクト全体/);
  assert.equal(a.text("#project-sync-restore-counts"), "いまと比べて：増える 2 件・減る 0 件・変わる 1 件");
  assert.match(a.text("#project-sync-restore-changes"), /増える：Assets\/Prefabs\/cube\.prefab/);

  // Cancelling sends nothing.
  await a.click(document.querySelector("#project-sync-restore-apply"));
  await a.act(delay);
  assert.equal(a.count("projectSyncRestoreApply"), 0);
  assert.match(asked[0], /^「MyWorld」を、2026-12-02 08:44（ca6f5e6・pc-a）の状態に戻します。/);
  assert.match(asked[0], /範囲：プロジェクト全体/);
  assert.match(asked[0], /いまと比べて：増える 2 件・減る 0 件・変わる 1 件/);
  assert.match(asked[0], /新しい記録として積み、履歴は書き換えません/);

  // Picking a file asks for a new view before anything can be restored.
  await a.check(document.querySelector('.project-sync-restore-pick[data-path="Assets/Prefabs/cube.prefab"]'));
  assert.ok(document.querySelector("#project-sync-restore-apply").disabled);
  assert.match(a.text("#project-sync-restore-pending"), /「選んだものだけで確かめる」を押してから/);
  await a.typeInto(document.querySelector("#project-sync-restore-paths"), "Assets/Prefabs\n");
  await a.click(document.querySelector("#project-sync-restore-view-selected"));
  await a.wait(() => document.querySelector("#project-sync-restore-selected"), "for the partial view");
  assert.deepEqual(a.calls.filter((call) => call[0] === "projectSyncRestoreView")[1], ["projectSyncRestoreView", world.path, FIRST, ["Assets/Prefabs/cube.prefab", "Assets/Prefabs"]]);
  assert.match(a.text("#project-sync-restore"), /（\.meta とフォルダの中身を含めて 2 件）/);
  assert.match(a.text("#project-sync-restore-selected"), /cube\.prefab\.meta/);
  assert.equal(a.text("#project-sync-restore-apply"), "選んだものをこの時点に戻す…");

  answer = true;
  await a.click(document.querySelector("#project-sync-restore-apply"));
  await a.wait(() => a.count("projectSyncRestoreApply") === 1, "for the restore");
  assert.match(asked[1], /範囲：選んだファイル・フォルダ（\.meta とフォルダの中身を含めて 2 件）/);
  assert.match(asked[1], /いまと比べて：増える 2 件・減る 0 件・変わる 0 件/);
  assert.deepEqual(a.calls.find((call) => call[0] === "projectSyncRestoreApply"), ["projectSyncRestoreApply", world.path, FIRST, ["Assets/Prefabs/cube.prefab", "Assets/Prefabs"]]);
  // Busy: this row says so and every row action waits.
  assert.match(a.rowOf("MyWorld").querySelector(".project-sync-row-busy").textContent, /戻しています/);
  assert.ok([...document.querySelectorAll(".project-sync-row button")].every((node) => node.disabled));
  assert.ok(document.querySelector("#project-sync-restore-apply").disabled);
  await a.act(async () => { document.querySelector("#project-sync-restore-apply").dispatchEvent(new a.window.Event("click", { bubbles: true })); await delay(); });
  assert.equal(a.count("projectSyncRestoreApply"), 1);
  work.resolve({
    outcome: "restored", plan: plan(FIRST, ["Assets/Prefabs"]), before: "8635ce4bbbb", commit: "6857737cccc",
    report: { phase: "synced", messages: ["pull: 取り込みました", "2026-12-02 08:44 の状態に戻しました（新しい記録 6857737cccc）。戻す前の状態は 8635ce4bbbb です。"] },
  });
  await a.wait(() => a.text("#project-sync-restore-result").includes("の状態に戻しました"), "for the result");
  assert.match(a.text("#project-sync-restore-result"), /新しい記録 6857737cccc/);
  assert.match(a.text("#project-sync-restore-result"), /元に戻すには、履歴の 8635ce4 の時点に戻してください。/);
  assert.doesNotMatch(a.text("#project-sync-restore-result"), /pull: 取り込みました/);
  assert.equal(document.querySelector("#project-sync-restore"), null, "the view is cleared after a restore");
  assert.equal(a.count("projectSyncHistory"), 2, "the history is read again (the new record is on top)");
  assert.ok([...document.querySelectorAll(".project-sync-row button")].every((node) => !node.disabled));
});

test("a refused restore shows the engine's reason unchanged and keeps the view", async (t) => {
  const world = row("MyWorld", ROOT);
  const reason = "サーバーに届かないため、いまの状態を先に送れませんでした。戻す直前の状態が履歴に残らないので、戻していません。";
  let reply = () => ({ outcome: "refused", plan: plan(FIRST), before: HEAD, commit: null, report: { phase: "offline", messages: ["fetch failed", reason] } });
  const a = await mount(t, {
    projectSyncProjects: () => registry([world]),
    projectSyncSyncStatus: () => snapshot([status(world.path, "MyWorld", "offline")]),
    projectSyncHistory: () => ({ entries: [entry(FIRST, "2026-12-02 08:44")], skip: 0, limit: 20, next_skip: null, head: HEAD, unsent: 0, behind: 0, messages: [] }),
    projectSyncRestoreView: (_path, target, paths) => plan(target, paths),
    projectSyncRestoreApply: () => reply(),
  });
  await a.wait(() => a.rowOf("MyWorld") && a.button(a.rowOf("MyWorld"), "履歴・過去に戻す…"), "for the row");
  await a.click(a.button(a.rowOf("MyWorld"), "履歴・過去に戻す…"));
  await a.wait(() => document.querySelector('#project-sync-history-list [data-action="view"]'), "for the history");
  await a.click(document.querySelector('#project-sync-history-list [data-action="view"]'));
  await a.wait(() => document.querySelector("#project-sync-restore-apply"), "for the view");
  // Offline may be over by now, so the engine decides.
  assert.equal(document.querySelector("#project-sync-restore-blocked"), null);
  await a.click(document.querySelector("#project-sync-restore-apply"));
  await a.wait(() => a.text("#project-sync-restore-result").includes("戻していません"), "for the refusal");
  assert.equal(a.text("#project-sync-restore-result"), reason);
  assert.ok(document.querySelector("#project-sync-restore"), "the view stays");
  reply = () => Promise.reject("戻せません: .meta が無くなります: Assets/Prefabs/cube.prefab");
  await a.click(document.querySelector("#project-sync-restore-apply"));
  await a.wait(() => a.text("#project-sync-restore-result").includes(".meta が無くなります"), "for the error");
  assert.equal(a.text("#project-sync-restore-result"), "戻せません: .meta が無くなります: Assets/Prefabs/cube.prefab");
});

test("no restore is offered while the row is in a state the engine refuses, and blocking reasons stop it", async (t) => {
  const world = row("MyWorld", ROOT);
  let state = "paused-conflict";
  let blocking = [];
  const a = await mount(t, {
    projectSyncProjects: () => registry([world]),
    projectSyncSyncStatus: () => snapshot([status(world.path, "MyWorld", state)]),
    projectSyncHistory: () => ({ entries: [entry(FIRST, "2026-12-02 08:44")], skip: 0, limit: 20, next_skip: null, head: HEAD, unsent: 0, behind: 0, messages: [] }),
    projectSyncRestoreView: (_path, target, paths) => plan(target, paths, { blocking }),
    projectSyncConflictView: () => conflictView(),
  });
  await a.wait(() => a.rowOf("MyWorld") && a.button(a.rowOf("MyWorld"), "履歴・過去に戻す…"), "for the row");
  await a.click(a.button(a.rowOf("MyWorld"), "履歴・過去に戻す…"));
  await a.wait(() => document.querySelector('#project-sync-history-list [data-action="view"]'), "for the history");
  await a.click(document.querySelector('#project-sync-history-list [data-action="view"]'));
  await a.wait(() => document.querySelector("#project-sync-restore"), "for the view");
  assert.equal(document.querySelector("#project-sync-restore-apply"), null);
  assert.match(a.text("#project-sync-restore-blocked"), /競合で止まっているため、いまは戻せません。先に競合を解決してください。/);
  state = "unity-running";
  await a.wait(() => a.text("#project-sync-restore-blocked").includes("Unity が開いているため"), "for the Unity state");
  state = "idle";
  blocking = [".meta が無くなります: Assets/Prefabs/cube.prefab"];
  await a.wait(() => document.querySelector("#project-sync-restore-apply"), "for the button");
  await a.click(document.querySelector('#project-sync-history-list [data-action="view"]'));
  await a.wait(() => document.querySelector("#project-sync-restore-blocking"), "for the blocking reasons");
  assert.match(a.text("#project-sync-restore-blocking"), /戻せません：\.meta が無くなります: Assets\/Prefabs\/cube\.prefab/);
  assert.ok(document.querySelector("#project-sync-restore-apply").disabled);
});

test("typed restore paths must be relative inside the project before anything is asked", async (t) => {
  const world = row("MyWorld", ROOT);
  const a = await mount(t, {
    projectSyncProjects: () => registry([world]),
    projectSyncSyncStatus: () => snapshot([status(world.path, "MyWorld", "idle")]),
    projectSyncHistory: () => ({ entries: [entry(FIRST, "2026-12-02 08:44")], skip: 0, limit: 20, next_skip: null, head: HEAD, unsent: 0, behind: 0, messages: [] }),
    projectSyncRestoreView: (_path, target, paths) => plan(target, paths),
  });
  await a.wait(() => a.rowOf("MyWorld") && a.button(a.rowOf("MyWorld"), "履歴・過去に戻す…"), "for the row");
  await a.click(a.button(a.rowOf("MyWorld"), "履歴・過去に戻す…"));
  await a.wait(() => document.querySelector('#project-sync-history-list [data-action="view"]'), "for the history");
  await a.click(document.querySelector('#project-sync-history-list [data-action="view"]'));
  await a.wait(() => document.querySelector("#project-sync-restore-paths"), "for the view");
  for (const [typed, reason] of [["../Other", /「\.\.」を含むパス/], ["C:\\Example\\UnityProjects\\MyWorld\\Assets", /相対パスで指定/], ["/Assets", /相対パスで指定/]]) {
    await a.typeInto(document.querySelector("#project-sync-restore-paths"), typed);
    await a.click(document.querySelector("#project-sync-restore-view-selected"));
    await a.wait(() => reason.test(a.text("#project-sync-restore-result")), `for the refusal of ${typed}`);
  }
  assert.equal(a.count("projectSyncRestoreView"), 1, "only the first whole view was asked");
});

// ---- 見本・文・境界 ----

test("pure helpers: result and confirmation texts keep the engine's words", async () => {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const m = await server.ssrLoadModule("/src/projectSyncResolve.ts");
    assert.deepEqual(m.restoreResultText({ outcome: "nothing", plan: plan(FIRST), before: HEAD, commit: null, report: { phase: "synced", messages: ["選んだ時点と同じなので、何も変えませんでした。"] } }),
      { ok: true, text: "選んだ時点と同じなので、何も変えませんでした。" });
    assert.equal(m.restoreResultText({ outcome: "refused", plan: plan(FIRST), before: null, commit: null, report: { phase: "locked", messages: [] } }).text, "戻していません（locked）。");
    const text = m.restoreConfirmText("MyWorld", plan(FIRST, [], { uncommitted: ["Assets/note.txt"], target: entry(FIRST, "2026-12-02 08:44", { host: "" }) }));
    assert.match(text, /「MyWorld」を、2026-12-02 08:44（ca6f5e6）の状態に戻します。/);
    assert.match(text, /未記録の変更 1 件は、戻す前に記録して送ります。/);
    assert.equal(m.restoreBlockedText("idle"), null);
    assert.equal(m.restoreBlockedText("offline"), null);
    assert.match(m.restoreBlockedText("paused-open-unsynced"), /「同期をやり直す」か「この状態を記録する」/);
    assert.equal(m.relativePathProblem("Assets/a..b.txt"), null);
    assert.match(m.relativePathProblem("Assets\\..\\x"), /\.\./);
    assert.match(m.relativePathProblem("  "), /空/);
    assert.deepEqual(m.typedPaths(" Assets/A \r\n\r\nAssets/B\n"), ["Assets/A", "Assets/B"]);
    assert.deepEqual(m.sideLines(null, "このPC"), ["このPC：変更なし"]);
    assert.equal(m.conflictResultText({ phase: "synced", pushed: true, messages: [] }).text, "選んだ内容で確定し、送信しました。");
    assert.deepEqual(m.historyMarks(entry(FIRST, "t", { kind: "recover" })), ["競合の解決"]);
  } finally {
    await server.close();
  }
});

test("the preview shows a fictional conflict and history, and refuses to resolve or restore", async () => {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const { dispatch } = await server.ssrLoadModule("/src/preview/api.ts");
    await assert.rejects(dispatch("project_sync_history", { path: "x", skip: 0, limit: 20 }), /オフ/);
    await dispatch("project_sync_set_enabled", { enabled: true });
    const conflict = await dispatch("project_sync_conflict_view", { path: "x" });
    assert.equal(conflict.phase, "paused-conflict");
    assert.ok(conflict.files.some((file) => file.conflict) && conflict.files.some((file) => file.default_take));
    const history = await dispatch("project_sync_history", { path: "x", skip: 0, limit: 20 });
    assert.ok(history.entries.length >= 2 && history.entries[0].current);
    assert.ok(history.entries.every((item) => /^pc-[ab]$/.test(item.host)));
    const view = await dispatch("project_sync_restore_view", { path: "x", target: history.entries[1].id, paths: [] });
    assert.equal(view.whole, true);
    assert.ok(view.changes.length > 0);
    const partial = await dispatch("project_sync_restore_view", { path: "x", target: history.entries[1].id, paths: ["Assets\\Prefabs"] });
    assert.equal(partial.whole, false);
    assert.ok(partial.changes.every((item) => item.path.startsWith("Assets/Prefabs")));
    for (const command of ["project_sync_conflict_apply", "project_sync_recover_view", "project_sync_recover_open", "project_sync_restore_apply"]) {
      await assert.rejects(dispatch(command, { path: "x", choices: [], choice: "retry", target: "ca6f5e6", paths: [] }), /見本/, command);
    }
    await dispatch("project_sync_set_enabled", { enabled: false });
  } finally {
    await server.close();
  }
});

test("the resolve screens stay inside the tab, confirm through confirmAction, and store or log nothing", () => {
  for (const file of [
    "src/projectSyncResolve.ts",
    "src/components/projectSync/ProjectSyncConflict.tsx",
    "src/components/projectSync/ProjectSyncRecover.tsx",
    "src/components/projectSync/ProjectSyncHistory.tsx",
  ]) {
    const text = readFileSync(file, "utf8");
    assert.doesNotMatch(text, /localStorage|sessionStorage|console\./, file);
    assert.doesNotMatch(text, /window\.confirm\(/, `${file} uses confirmAction`);
    assert.doesNotMatch(text, /ProjectsPage|ProjectDetailPage|UnityProjects|openUnityProject|syncExport|remoteSync/, file);
    if (file.endsWith(".tsx") && !file.includes("Recover") && !file.includes("Conflict.tsx")) assert.match(text, /deps\.confirm\(restoreConfirmText/);
  }
  assert.match(readFileSync("src/components/projectSync/ProjectSyncConflict.tsx", "utf8"), /deps\.confirm\(conflictConfirmText/);
  assert.match(readFileSync("src/components/projectSync/ProjectSyncRecover.tsx", "utf8"), /deps\.confirm\(recoverConfirmText/);
  // The screens' dialogs go through the tab's shared confirm, which awaits confirmAction and holds the busy state.
  assert.match(readFileSync("src/components/projectSync/ProjectSyncWorkspace.tsx", "utf8"), /panelConfirmRef\.current = true;[\s\S]*?return await confirmAction\(text\);/);
  // The "next stage" placeholders are gone.
  for (const file of ["src/projectSyncProjects.ts", "src/components/projectSync/ProjectSyncRowItem.tsx", "src/pages/ProjectSyncPage.tsx"]) {
    assert.doesNotMatch(readFileSync(file, "utf8"), /次の段階|project-sync-next-stage|nextStageText/, file);
  }
  // Every new command is registered on the Rust side.
  const api = readFileSync("src/api.ts", "utf8");
  const lib = readFileSync("src-tauri/src/lib.rs", "utf8");
  for (const name of ["conflict_view", "conflict_apply", "recover_view", "recover_open", "history", "restore_view", "restore_apply"]) {
    assert.match(api, new RegExp(`"project_sync_${name}"`), name);
    assert.match(lib, new RegExp(`project_sync::resolve::project_sync_${name},`), name);
  }
});
