import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseHTML } from "linkedom";
import { createServer } from "vite";

function setupDom(url = "http://127.0.0.1:1420/#/settings/agent-permissions") {
  const { window } = parseHTML("<!doctype html><html><body><div id=\"root\"></div></body></html>");
  window.location = new URL(url);
  for (const name of ["window", "document", "location", "HTMLElement", "HTMLInputElement", "Event", "CustomEvent", "EventTarget"]) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: window[name] });
  }
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { userAgent: "test", clipboard: { writeText: async () => {} } },
  });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  return window;
}

test("permission summary reflects every permission state", async () => {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const mod = await server.ssrLoadModule("/src/agentPermissions.ts");
    assert.equal(
      mod.permissionSummary(mod.DEFAULT_MCP_PERMISSIONS),
      "許可中：ライブラリの閲覧、ファイル・パス、Unity プロジェクト",
    );
    assert.match(mod.permissionSummary(mod.RESTRICTED_MCP_PERMISSIONS), /^すべて制限中/);
    assert.equal(
      mod.permissionSummary({
        allowLibrary: true,
        allowFiles: false,
        allowUnityProject: false,
        download: "ask",
        allowUnityImport: true,
        includeAdult: true,
      }),
      "許可中：ライブラリの閲覧、ダウンロード（確認あり）、Unity へのインポート、R-18 を含む",
    );
    assert.match(
      mod.permissionSummary({ ...mod.RESTRICTED_MCP_PERMISSIONS, download: "auto" }),
      /ダウンロード（確認なし）/,
    );
    assert.equal(mod.samePermissions(mod.DEFAULT_MCP_PERMISSIONS, { ...mod.DEFAULT_MCP_PERMISSIONS }), true);
    assert.equal(mod.samePermissions(mod.DEFAULT_MCP_PERMISSIONS, mod.RESTRICTED_MCP_PERMISSIONS), false);
  } finally {
    await server.close();
  }
});

test("preview API persists all MCP permissions including download modes", async () => {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const { dispatch } = await server.ssrLoadModule("/src/preview/api.ts");
    const initial = await dispatch("mcp_status", {});
    assert.equal(initial.enabled, false);
    assert.deepEqual(initial.permissions, {
      allowLibrary: true,
      allowFiles: true,
      allowUnityProject: true,
      download: "off",
      allowUnityImport: false,
      includeAdult: false,
    });

    const next = {
      allowLibrary: false,
      allowFiles: true,
      allowUnityProject: false,
      download: "auto",
      allowUnityImport: true,
      includeAdult: true,
    };
    const saved = await dispatch("set_mcp_settings", { enabled: true, permissions: next });
    assert.equal(saved.enabled, true);
    assert.deepEqual(saved.permissions, next);
    assert.deepEqual((await dispatch("mcp_status", {})).permissions, next);
  } finally {
    await server.close();
  }
});

test("AgentSettings links to the permissions subpage and AgentPermissionsPage updates each permission", async () => {
  const window = setupDom();
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  let root;
  try {
    const { act, createElement } = await import("react");
    const { createRoot } = await import("react-dom/client");
    const { api } = await server.ssrLoadModule("/src/api.ts");
    const { ShellProvider } = await server.ssrLoadModule("/src/App.tsx");
    const { AgentSettings } = await server.ssrLoadModule("/src/components/AgentSettings.tsx");
    const { AgentPermissionsPage } = await server.ssrLoadModule("/src/pages/AgentPermissionsPage.tsx");

    let state = {
      enabled: true,
      permissions: {
        allowLibrary: true,
        allowFiles: true,
        allowUnityProject: true,
        download: "off",
        allowUnityImport: false,
        includeAdult: false,
      },
      command: "C:\\VRCLibMan.exe",
    };
    api.mcpStatus = async () => ({ ...state, permissions: { ...state.permissions } });
    api.setMcpSettings = async (enabled, permissions) => {
      state = { ...state, enabled, permissions: { ...permissions } };
      return { ...state, permissions: { ...state.permissions } };
    };
    api.agentClients = async () => [];

    const tick = () => new Promise((resolve) => setTimeout(resolve, 10));
    const notices = [];
    const shell = {
      revision: 0,
      refresh() {},
      notify(message) { notices.push(message); },
      fail(message) { throw new Error(message); },
      builtinBrowser: false,
      refreshAccount() {},
      workInProgress: false,
      searchQuery: "",
      setSearchQuery() {},
    };

    root = createRoot(document.getElementById("root"));
    await act(async () => {
      root.render(createElement(AgentSettings, { onNotify: shell.notify, onFail: shell.fail }));
      await tick();
    });
    const manageLink = document.querySelector('#settings-ai-agent-permissions a[href="#/settings/agent-permissions"]');
    assert.ok(manageLink, "Settings row links to #/settings/agent-permissions");
    assert.equal(manageLink.textContent, "権限を管理");
    assert.ok(document.body.textContent.includes("許可中：ライブラリの閲覧、ファイル・パス、Unity プロジェクト"));

    await act(async () => {
      root.render(createElement(ShellProvider, { value: shell }, createElement(AgentPermissionsPage)));
      await tick();
    });
    assert.ok(document.body.textContent.includes("AI エージェントの権限"));

    // ダウンロードを「確認なしで許可」に変更
    const autoRadio = document.querySelector('input[name="mcp-download-mode"][value="auto"]');
    assert.ok(autoRadio);
    await act(async () => {
      autoRadio.click();
      await tick();
    });
    assert.equal(state.permissions.download, "auto");
    assert.ok(document.body.textContent.includes("確認なしで 1 件ずつダウンロードします"));

    // Unity へのインポートをオンに変更
    const importCheckbox = document.querySelector('#agent-perm-unity-import input[type="checkbox"]');
    assert.ok(importCheckbox);
    await act(async () => {
      importCheckbox.checked = true;
      importCheckbox.dispatchEvent(new window.Event("click", { bubbles: true }));
      await tick();
    });
    assert.equal(state.permissions.allowUnityImport, true);

    // R-18 をオンに変更
    const adultCheckbox = document.querySelector('#agent-perm-adult input[type="checkbox"]');
    assert.ok(adultCheckbox);
    await act(async () => {
      adultCheckbox.checked = true;
      adultCheckbox.dispatchEvent(new window.Event("click", { bubbles: true }));
      await tick();
    });
    assert.equal(state.permissions.includeAdult, true);

    // 「すべて制限する」ボタンで全オフ
    const restrictBtn = [...document.querySelectorAll("button")].find((btn) => btn.textContent === "すべて制限する");
    assert.ok(restrictBtn);
    await act(async () => {
      restrictBtn.dispatchEvent(new window.Event("click", { bubbles: true }));
      await tick();
    });
    assert.deepEqual(state.permissions, {
      allowLibrary: false,
      allowFiles: false,
      allowUnityProject: false,
      download: "off",
      allowUnityImport: false,
      includeAdult: false,
    });
    assert.ok(notices.some((msg) => msg.includes("すべて制限しました")));

    // 「設定へ戻る」を押すと #/settings に戻る
    const backLink = [...document.querySelectorAll("a")].find((a) => a.textContent === "設定へ戻る");
    assert.ok(backLink);
    await act(async () => {
      backLink.dispatchEvent(new window.Event("click", { bubbles: true, cancelable: true }));
      await tick();
    });
    assert.equal(window.location.hash, "#/settings");

    await act(async () => { root.render(null); });
  } finally {
    await server.close();
  }
});

test("App wires the #/settings/agent-permissions subpage route", () => {
  const app = readFileSync("src/App.tsx", "utf8");
  assert.match(app, /parts\[0\] === "settings" && parts\[1\] === "agent-permissions"/);
  assert.match(app, /route\.id === "agent-permissions" \? <AgentPermissionsPage \/> : <SettingsPage \/>/);
});
