import assert from "node:assert/strict";
import test from "node:test";
import { parseHTML } from "linkedom";
import { createServer } from "vite";

// Values that come from project files, the sync peer, product data or the address bar must not
// break a screen while it draws.

async function withModules(paths, run) {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    await run(...(await Promise.all(paths.map((path) => server.ssrLoadModule(path)))));
  } finally {
    await server.close();
  }
}

const INHERITED = ["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"];

test("a package or label key named like an Object property reads as unknown, not as Object's own value", async () => {
  await withModules(
    ["/src/unityProjects.ts", "/src/lookup.ts", "/src/classificationLog.ts", "/src/projectSyncProjects.ts", "/src/projectSync.ts"],
    (projects, lookup, log, syncProjects, sync) => {
      for (const name of INHERITED) {
        assert.equal(projects.vpmPackageLabel(name, {}), name, name);
        assert.equal(projects.vpmPackageLabel(name, { other: "x" }), name, name);
        assert.equal(lookup.ownString({}, name), undefined, name);
        assert.equal(lookup.ownValue({}, name), undefined, name);
        assert.equal(log.runKindLabel(name), name, name);
        assert.equal(log.classifierLabel(name), name, name);
        assert.equal(log.runNoteLabel("reclassify", name), name, name);
        assert.equal(syncProjects.stateLabel(name), name, name);
        assert.equal(sync.transportText(name), null, name);
      }
      // A display name that is not text is ignored rather than trimmed.
      assert.equal(projects.vpmPackageLabel("com.example.tool", { "com.example.tool": 42 }), "com.example.tool");
      assert.equal(projects.vpmPackageLabel("com.example.tool", { "com.example.tool": "見本ツール" }), "見本ツール（com.example.tool）");
      assert.equal(lookup.ownString({ a: "b" }, "a"), "b");
    },
  );
});

test("a server repository name is used as the default clone folder only when it is one safe folder name", async () => {
  await withModules(["/src/projectSyncProjects.ts", "/src/projectSyncResolve.ts"], (syncProjects, resolve) => {
    assert.equal(syncProjects.defaultCloneDest("C:\\Example\\Projects", "MyWorld"), "C:\\Example\\Projects\\MyWorld");
    assert.equal(syncProjects.defaultCloneDest("/home/alice/projects", "My World 2"), "/home/alice/projects/My World 2");
    for (const name of ["..", ".", ".git", "../evil", "a/b", "a\\b", "C:", "bad\u0000name", "line\nbreak", "", "x".repeat(256)]) {
      assert.equal(syncProjects.defaultCloneDest("/home/alice/projects", name), "", JSON.stringify(name));
    }
    assert.equal(resolve.isProjectSyncTake("local"), true);
    assert.equal(resolve.isProjectSyncTake("remote"), true);
    for (const value of [undefined, null, "", "both", Object, {}]) assert.equal(resolve.isProjectSyncTake(value), false);
  });
});

test("a malformed address is read without throwing while the screen draws", async () => {
  await withModules(["/src/App.tsx"], ({ parseRoute }) => {
    for (const hash of ["#/avatar/%E0%A4%A", "#/avatar/x/files/%", "#/classification-log/%zz", "#/assets/%", "#/projects/%E0"]) {
      assert.doesNotThrow(() => parseRoute(hash), hash);
    }
    assert.equal(parseRoute("#/avatar/%E0%A4%A").page, "avatar");
    assert.equal(parseRoute("#/avatar/a%20b").id, "a b");
    assert.equal(parseRoute("#/classification-log/%zz").page, "classification-log");
    assert.equal(parseRoute("#/").page, "avatars");
  });
});

test("an error while a screen draws shows a quiet way back, logs the error, and clears on the next page", async () => {
  const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  window.location = new URL("http://127.0.0.1:1420/#/");
  for (const name of ["window", "document", "location", "HTMLElement", "Event", "CustomEvent", "EventTarget", "MouseEvent"]) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: window[name] });
  }
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { userAgent: "test" } });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  const logged = [];
  const original = console.error;
  console.error = (...args) => { logged.push(args); };
  let root;
  try {
    const { act, createElement } = await import("react");
    const { createRoot } = await import("react-dom/client");
    const { AppErrorBoundary } = await server.ssrLoadModule("/src/components/AppErrorBoundary.tsx");
    function Broken() {
      throw new Error("見本の描画エラー");
    }
    root = createRoot(document.getElementById("root"));
    await act(async () => { root.render(createElement(AppErrorBoundary, { resetKey: "#/broken" }, createElement(Broken))); });
    const fallback = document.querySelector('[role="alert"]');
    assert.ok(fallback, "a fallback is shown instead of a blank window");
    assert.match(fallback.textContent, /この画面を表示できませんでした/);
    const buttons = [...fallback.querySelectorAll("button")].map((node) => node.textContent);
    assert.deepEqual(buttons, ["再読み込み"]);
    assert.equal(fallback.querySelector("a").getAttribute("href"), "#/");
    assert.ok(logged.some((args) => args.some((arg) => arg instanceof Error && arg.message === "見本の描画エラー")), "the error is logged");
    await act(async () => { root.render(createElement(AppErrorBoundary, { resetKey: "#/" }, createElement("p", { id: "ok" }, "戻りました"))); });
    assert.equal(document.querySelector('[role="alert"]'), null);
    assert.equal(document.getElementById("ok").textContent, "戻りました");
  } finally {
    console.error = original;
    if (root) {
      const { act } = await import("react");
      await act(async () => { root.render(null); });
    }
    await server.close();
  }
});
