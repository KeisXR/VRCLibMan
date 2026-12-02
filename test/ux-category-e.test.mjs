import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseHTML } from "linkedom";
import { createServer } from "vite";

function setupDom(url = "http://localhost:1420/") {
  const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  window.location = new URL(url);
  for (const name of [
    "window",
    "document",
    "location",
    "HTMLElement",
    "HTMLInputElement",
    "HTMLButtonElement",
    "Element",
    "Event",
    "KeyboardEvent",
    "CustomEvent",
    "EventTarget",
  ]) {
    if (window[name] !== undefined) {
      Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: window[name] });
    }
  }
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { userAgent: "test", clipboard: { writeText: async () => {} } },
  });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  return window;
}

test("E-1: AssetUpdates pauses polling when hidden, reloads on re-show, and avoids O(N*M) nested scan", () => {
  const src = readFileSync("src/components/AssetUpdates.tsx", "utf8");
  assert.match(src, /document\.visibilityState === "hidden"/);
  assert.match(src, /addEventListener\("visibilitychange"/);
  assert.match(src, /new Set\(\(status\?\.rows \?\? \[\]\)\.map\(\(r\) => r\.boothId\)\)/);
  assert.match(src, /if \(hidden\) return \[\];/);
  assert.doesNotMatch(src, /!status\?\.rows\.some\(\(r\) => r\.boothId === p\.boothId\)/);
});

test("E-1: SettingsPage limits remoteSyncStatus polling to settings-library and visible tab", () => {
  const src = readFileSync("src/pages/SettingsPage.tsx", "utf8");
  assert.match(src, /if \(activeCategory !== "settings-library"\) return;/);
  assert.match(src, /addEventListener\("visibilitychange"/);
});

test("E-1: ProductExclusions defers managedProducts() while ImportPage details is closed", async () => {
  const window = setupDom("http://localhost:1420/#/import");
  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  let root;
  const tick = () => new Promise((resolve) => setTimeout(resolve, 15));
  try {
    const { api } = await server.ssrLoadModule("/src/api.ts");
    const { ShellProvider } = await server.ssrLoadModule("/src/App.tsx");
    const { ProductExclusions } = await server.ssrLoadModule("/src/components/ProductExclusions.tsx");
    let calls = 0;
    const orig = api.managedProducts;
    api.managedProducts = async () => {
      calls += 1;
      return Array.from({ length: 120 }, (_, i) => ({
        boothId: String(1000 + i),
        title: `商品 ${i + 1}`,
        shop: "Shop",
        category: "outfit",
        excluded: false,
      }));
    };
    const shell = {
      revision: 0,
      refresh() {},
      notify() {},
      fail(message) { throw new Error(message); },
      builtinBrowser: false,
      refreshAccount() {},
      workInProgress: false,
      searchQuery: "",
      setSearchQuery() {},
    };
    root = createRoot(document.getElementById("root"));
    await act(async () => {
      root.render(createElement(ShellProvider, { value: shell }, createElement(ProductExclusions, { active: false })));
      await tick();
    });
    assert.equal(calls, 0, "closed details must not call api.managedProducts()");

    await act(async () => {
      root.render(createElement(ShellProvider, { value: shell }, createElement(ProductExclusions, { active: true })));
      await tick();
    });
    assert.equal(calls, 1, "opening loads managedProducts()");
    assert.equal(document.querySelectorAll(".exclusion-list li").length, 100, "starts with 100 items");
    const more = [...document.querySelectorAll("button")].find((b) => b.textContent.includes("さらに表示（残り 20 件）"));
    assert.ok(more, "shows load-more button with remaining count");
    await act(async () => {
      more.dispatchEvent(new window.Event("click", { bubbles: true }));
      await tick();
    });
    assert.equal(document.querySelectorAll(".exclusion-list li").length, 120, "clicking load-more shows remaining items");
    api.managedProducts = orig;
  } finally {
    if (root) await act(async () => root.unmount());
    await server.close();
  }
});

test("E-1 & E-2 & E-4 & E-5: KnowledgeEditor uses useMemo/useDeferredValue, load-more, tab keys, Ctrl+S, and stacked scroll", async () => {
  const src = readFileSync("src/components/KnowledgeEditor.tsx", "utf8");
  assert.match(src, /useDeferredValue/);
  assert.match(src, /tabKeyTarget/);
  assert.match(src, /event\.key\.toLowerCase\(\) !== "s"/);
  assert.match(src, /width <= 800/);

  const window = setupDom();
  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  let root;
  const tick = () => new Promise((resolve) => setTimeout(resolve, 15));
  try {
    const { api } = await server.ssrLoadModule("/src/api.ts");
    const { KnowledgeEditor } = await server.ssrLoadModule("/src/components/KnowledgeEditor.tsx");
    let savedName = null;
    const origSave = api.saveAvatar;
    api.saveAvatar = async (payload) => {
      savedName = payload.displayName;
      return payload.id || "saved-1";
    };
    const knowledge = {
      avatars: Array.from({ length: 225 }, (_, i) => ({
        id: `av-${i}`,
        displayName: `アバター ${i + 1}`,
        baseBody: null,
        aliases: [],
        notes: "",
        isBuiltin: true,
        owned: i === 0,
      })),
      baseBodies: [{ id: "b1", displayName: "素体A", note: "" }],
    };
    root = createRoot(document.getElementById("root"));
    await act(async () => {
      root.render(createElement(KnowledgeEditor, { knowledge, onChanged() {}, notify() {}, fail(m) { throw new Error(m); } }));
      await tick();
    });
    assert.equal(document.querySelectorAll(".knowledge-list button:not(.knowledge-more)").length, 200);
    const more = document.querySelector(".knowledge-more");
    assert.ok(more && more.textContent.includes("さらに表示（残り 25 件）"));
    await act(async () => {
      more.dispatchEvent(new window.Event("click", { bubbles: true }));
      await tick();
    });
    assert.equal(document.querySelectorAll(".knowledge-list button:not(.knowledge-more)").length, 225);

    // ArrowRight on tablist switches to bodies tab
    const avatarsTab = document.getElementById("knowledge-tab-avatars");
    const bodiesTab = document.getElementById("knowledge-tab-bodies");
    assert.equal(avatarsTab.getAttribute("tabindex"), "0");
    assert.equal(bodiesTab.getAttribute("tabindex"), "-1");
    const keyDown = (el, init) => {
      const ev = Object.assign(new window.Event("keydown", { bubbles: true, cancelable: true }), init);
      el.dispatchEvent(ev);
    };
    await act(async () => {
      keyDown(avatarsTab, { key: "ArrowRight" });
      await tick();
    });
    assert.equal(bodiesTab.getAttribute("aria-selected"), "true");
    assert.equal(bodiesTab.getAttribute("tabindex"), "0");
    // Home switches back to avatars
    await act(async () => {
      keyDown(bodiesTab, { key: "Home" });
      await tick();
    });
    assert.equal(avatarsTab.getAttribute("aria-selected"), "true");

    // Ctrl+S saves when dirty/new displayName is present
    const input = document.querySelector(".knowledge-editor .field input");
    assert.ok(input, "displayName input exists");
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
      setter.call(input, "新規テストアバター");
      const propsKey = Object.keys(input).find((name) => name.startsWith("__reactProps$"));
      const onChange = propsKey ? input[propsKey].onChange : null;
      if (onChange) onChange({ target: input, currentTarget: input });
      else input.dispatchEvent(new window.Event("input", { bubbles: true }));
      await tick();
    });
    await act(async () => {
      keyDown(input, { key: "s", ctrlKey: true });
      await tick();
    });
    assert.equal(savedName, "新規テストアバター");
    api.saveAvatar = origSave;
  } finally {
    if (root) await act(async () => root.unmount());
    await server.close();
  }
});

test("E-2: SearchPage and AvatarDetailPage use useProgressiveCount, and AddAvatarItem / UnityOpenDialog / ImportPage add list controls", () => {
  const search = readFileSync("src/pages/SearchPage.tsx", "utf8");
  assert.match(search, /useProgressiveCount/);
  const detail = readFileSync("src/pages/AvatarDetailPage.tsx", "utf8");
  assert.match(detail, /useProgressiveCount/);
  assert.match(detail, /さらに表示（残り \{remaining\} 件）/);
  const unity = readFileSync("src/components/UnityOpenDialog.tsx", "utf8");
  assert.match(unity, /パッケージ名で検索/);
  assert.match(unity, /すべて選択/);
  assert.match(unity, /選択を解除/);
  assert.doesNotMatch(unity, /すべてインポート|選んだものをインポート/);
  const imp = readFileSync("src/pages/ImportPage.tsx", "utf8");
  assert.match(imp, /formatBytes\(entry\.size\)/);
  assert.doesNotMatch(imp, /entry\.size\.toLocaleString\(\)\s*\}\s*bytes/);
  assert.match(imp, /表示中をすべて選択/);
  assert.match(imp, /すべて取り込まない/);
});

test("E-3: rightPanel tab cap aligns canAddTab/canAddWebTab with openTab and carries web loading state", async () => {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const panel = await server.ssrLoadModule("/src/rightPanel.ts");
    let state = panel.parseRightPanelTabs('{"tabs":["preview"],"active":0}');
    for (let i = 1; i <= 11; i++) {
      state = panel.focusWebTab(state, `booth-tab-${i}`, `Page ${i}`);
    }
    assert.equal(state.tabs.length, panel.RIGHT_PANEL_MAX_TABS);
    // Singleton already present can still be focused, new fixed kind or web tab cannot be added.
    assert.equal(panel.canAddTab(state, "preview", { builtinBrowser: true }), true);
    assert.equal(panel.canAddTab(state, "files", { builtinBrowser: true }), false);
    assert.equal(panel.canAddWebTab(state, { builtinBrowser: true }), false);
    assert.equal(panel.openTab(state, "files"), state, "openTab matches canAddTab at limit");

    const merged = panel.mergePanelWebTabs(state, [
      { tabId: "booth-tab-1", title: "Page 1", loading: true },
    ]);
    assert.equal(merged.tabs.find((t) => t.tabId === "booth-tab-1")?.loading, true);
    const done = panel.mergePanelWebTabs(merged, [
      { tabId: "booth-tab-1", title: "Page 1", loading: false },
    ]);
    assert.equal(done.tabs.find((t) => t.tabId === "booth-tab-1")?.loading, false);
  } finally {
    await server.close();
  }

  const rp = readFileSync("src/components/RightPanel.tsx", "utf8");
  assert.match(rp, /onAuxClick/);
  assert.match(rp, /browser-tab-loading/);
  assert.match(rp, /right-panel-detach-hint/);
  assert.match(rp, /right-panel-tab-index/);
});

test("E-4 & E-5: SetupWizard modal ARIA/inert & compactGuide resize tracking, AgentClients live region, ImportMethodWizard overflow edges, compact floating move", async () => {
  const setup = readFileSync("src/pages/SetupWizard.tsx", "utf8");
  assert.match(setup, /role="dialog"/);
  assert.match(setup, /aria-modal="true"/);
  assert.match(setup, /useModalFocus/);
  assert.match(setup, /manualCollapsed/);

  const app = readFileSync("src/App.tsx", "utf8");
  assert.match(app, /inert=\{setupBlocking \|\| undefined\}/);

  const agents = readFileSync("src/components/AgentClients.tsx", "utf8");
  assert.doesNotMatch(agents, /<div className="agent-client"[^>]*aria-live/);
  assert.match(agents, /<p className=\{`agent-state[^`]*`\} role="status" aria-live="polite">/);

  const wizard = readFileSync("src/components/ImportMethodWizard.tsx", "utf8");
  assert.match(wizard, /import-compare-wrap/);
  assert.match(wizard, /data-more-end/);

  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const float = await server.ssrLoadModule("/src/floatingPanel.ts");
    const compact = float.compactFloatRect(920, 640);
    const moved = float.moveCompactFloatRect(compact, -120, 80, 920, 640);
    assert.equal(moved.width, 320);
    assert.equal(moved.height, 136, "moving compact floating panel keeps 136px height");
    assert.equal(moved.left, compact.left - 120);
    assert.equal(moved.top, compact.top + 80);

    const layout = await server.ssrLoadModule("/src/uiLayout.ts");
    const narrowMax = layout.computeAppLayout({
      windowWidth: 920,
      railWidth: 232,
      railCollapsed: false,
      genreWidth: 200,
      browseGenre: true,
      panelOpen: true,
      panelMaximized: true,
      panelStoredWidth: 420,
    });
    assert.equal(narrowMax.narrow, true);
    assert.equal(narrowMax.panelMaximized, true, "narrow window can maximize right panel");
    assert.equal(narrowMax.panelDocked, true, "maximized panel occupies main grid column");
  } finally {
    await server.close();
  }
});
