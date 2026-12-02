import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createServer } from "vite";

async function withModules(paths, run) {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    await run(...(await Promise.all(paths.map((path) => server.ssrLoadModule(path)))));
  } finally {
    await server.close();
  }
}

test("B1: productRouteFromEditView and preferredUnityInstance resolve destinations accurately", async () => {
  await withModules(["/src/productNavigation.ts", "/src/unityOpen.ts"], ({ productRouteFromEditView }, { preferredUnityInstance }) => {
    assert.equal(
      productRouteFromEditView({ boothId: "100", category: "avatar", linkedAvatarIds: ["lime"] }),
      "#/avatar/lime",
    );
    assert.equal(
      productRouteFromEditView({ boothId: "200", category: "world", linkedAvatarIds: [] }),
      "#/worlds/item/200",
    );
    assert.equal(
      productRouteFromEditView({ boothId: "300", category: "outfit", linkedAvatarIds: ["lime"] }),
      "#/assets/item/300",
    );
    assert.equal(
      productRouteFromEditView({ boothId: "400", category: null, linkedAvatarIds: [] }),
      "#/import/item/400",
    );

    const instances = [
      { window: "w-1", project: "OtherProject", version: "2022.3.22f1" },
      { window: "w-2", project: "LimeOutfit", version: "2022.3.22f1" },
    ];
    const projects = [
      { id: "p1", name: "LimeOutfit", version: "2022.3.22f1", state: "ok" },
    ];
    assert.equal(preferredUnityInstance(instances, projects), "w-2");
    assert.equal(preferredUnityInstance(instances, []), null);
  });

  const dialog = readFileSync("src/components/UnityOpenDialog.tsx", "utf8");
  assert.match(dialog, /step:\s*"launching"/, "launching wait step keeps selection");
  assert.match(dialog, /対応プロジェクト/, "matching project badge");
  assert.match(dialog, /unity-open-need-link/, "missing dependency links to product");

  const detail = readFileSync("src/pages/AvatarDetailPage.tsx", "utf8");
  assert.match(detail, /const unityPath = savedPath \?\? remoteOpenPath/, "immediate & remote Unity open");

  const projectDetail = readFileSync("src/pages/ProjectDetailPage.tsx", "utf8");
  assert.match(projectDetail, /フォルダを表示/);
  assert.match(projectDetail, /optgroup label="所持アバター"/);
  assert.match(projectDetail, /optgroup label="未所持のアバター"/);
});

test("B2: pathBreadcrumbs, purchasesHref year preservation, and search folding work as expected", async () => {
  await withModules(
    ["/src/fileBrowser.ts", "/src/purchases.ts", "/src/searchUtils.ts"],
    ({ pathBreadcrumbs }, { purchasesHref }, { foldSearchText, matchesSearch, productHaystack }) => {
      assert.deepEqual(pathBreadcrumbs("C:\\Users\\Me\\Assets"), [
        { label: "C:\\", path: "C:\\" },
        { label: "Users", path: "C:\\Users" },
        { label: "Me", path: "C:\\Users\\Me" },
        { label: "Assets", path: "C:\\Users\\Me\\Assets" },
      ]);
      assert.deepEqual(pathBreadcrumbs("\\\\nas\\share\\vrc\\lime"), [
        { label: "\\\\nas\\share", path: "\\\\nas\\share" },
        { label: "vrc", path: "\\\\nas\\share\\vrc" },
        { label: "lime", path: "\\\\nas\\share\\vrc\\lime" },
      ]);
      assert.deepEqual(pathBreadcrumbs("/home/user/assets"), [
        { label: "/", path: "/" },
        { label: "home", path: "/home" },
        { label: "user", path: "/home/user" },
        { label: "assets", path: "/home/user/assets" },
      ]);

      assert.equal(purchasesHref("history", "avatar:lime", 2025), "#/purchases/group/avatar%3Alime?year=2025");
      assert.equal(purchasesHref("history", undefined, 2025), "#/purchases?year=2025");
      assert.equal(purchasesHref("summary"), "#/purchases/summary");

      assert.equal(foldSearchText("らいむ ＶＲＣ"), "ライム vrc");
      assert.equal(matchesSearch("ライム対応 衣装セット VRC", "らいむ ｖｒｃ"), true);
      assert.equal(matchesSearch("ライム対応 衣装セット", "しなの"), false);

      const haystack = productHaystack({
        title: "春ワンピ",
        shop: "テスト店",
        boothId: "123",
        descriptionSnippet: "",
        variations: [],
        downloads: [],
        localFiles: [],
        compatibleAvatars: [{ id: "lime", displayName: "ライム" }],
      });
      assert.equal(matchesSearch(haystack, "らいむ"), true);
    },
  );
});

test("B3: maintenance flows, knowledgeJump, and sidebar grouping are wired", async () => {
  await withModules(["/src/knowledgeJump.ts"], ({ openKnowledgeEditor, consumePendingKnowledgeJump }) => {
    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    globalThis.window = {
      location: { hash: "#/" },
      dispatchEvent() {},
      addEventListener() {},
      removeEventListener() {},
      setTimeout() { return 0; },
      clearTimeout() {},
    };
    globalThis.document = { getElementById: () => null };
    try {
      openKnowledgeEditor({ avatarId: "lime" });
      assert.deepEqual(consumePendingKnowledgeJump(), { avatarId: "lime" });
      assert.equal(consumePendingKnowledgeJump(), null);
      openKnowledgeEditor({ query: "シフォン" });
      assert.deepEqual(consumePendingKnowledgeJump(), { query: "シフォン" });
    } finally {
      globalThis.window = prevWindow;
      globalThis.document = prevDocument;
    }
  });

  const exclusions = readFileSync("src/components/ProductExclusions.tsx", "utf8");
  assert.match(exclusions, /更新確認の対象にする/);
  assert.match(exclusions, /!editingProduct\?\.excluded/);

  const importPage = readFileSync("src/pages/ImportPage.tsx", "utf8");
  assert.match(importPage, /setManageFilter\("all"\)/);
  assert.match(importPage, /フォルダを変更/);
  assert.match(importPage, /id="import-thumbnails"/);

  const app = readFileSync("src/App.tsx", "utf8");
  assert.match(app, /nav-sep/);
  assert.match(app, /collapsed \? navItems : navItems\.filter\(\(item\) => item\.icon !== "search"\)/);
});

test("B4: setup wizard orders storage before files and expands extension steps", async () => {
  await withModules(["/src/pages/SetupWizard.tsx"], ({ SETUP_STEPS, setupStepLabel }) => {
    assert.deepEqual([...SETUP_STEPS], ["extension", "library", "classify", "manual", "storage", "files", "presence"]);
    assert.equal(setupStepLabel("storage"), "初回セットアップ · 5 / 7");
    assert.equal(setupStepLabel("files"), "初回セットアップ · 6 / 7");
  });

  const boothSettings = readFileSync("src/components/BoothImportSettings.tsx", "utf8");
  assert.match(boothSettings, /<ExtensionInstructions collapsible=\{false\} \/>/);
  assert.match(boothSettings, /\{!requireChoice && \(/);

  const app = readFileSync("src/App.tsx", "utf8");
  assert.match(app, /notify\(landing\.message, undefined, \{ persist: true \}\)/);
});

test("B5: viewState persistence, unified filterProjects, and conditional appSearchIndex entries", async () => {
  await withModules(
    ["/src/viewState.ts", "/src/unityProjects.ts", "/src/appSearchIndex.ts"],
    (
      { readViewState, writeViewState, readScrollTop, writeScrollTop, clearViewState },
      { filterProjects },
      { APP_SEARCH_ENTRIES, appEntryNote, appEntryTargets },
    ) => {
      clearViewState();
      assert.deepEqual(readViewState("avatars", { query: "", grouped: true }), { query: "", grouped: true });
      writeViewState("avatars", { query: "ライム", grouped: false });
      assert.deepEqual(readViewState("avatars", { query: "", grouped: true }), { query: "ライム", grouped: false });
      writeScrollTop("#/projects", 420);
      assert.equal(readScrollTop("#/projects"), 420);
      clearViewState();
      assert.equal(readScrollTop("#/projects"), 0);

      const projects = [
        { id: "p1", name: "ライム衣装プロジェクト", path: "C:\\VRC\\Lime", kind: "avatar", hidden: false, avatars: [{ id: "lime", name: "ライム" }] },
      ];
      assert.equal(filterProjects(projects, "らいむ ｖｒｃ", false, "all").length, 1);

      const filesEntry = APP_SEARCH_ENTRIES.find((e) => e.key === "panel:files");
      assert.equal(filesEntry?.panelTab, "files");

      const bridgeEntry = APP_SEARCH_ENTRIES.find((e) => e.key === "setting:settings-unity-bridge-folder");
      assert.ok(bridgeEntry);
      assert.match(appEntryNote(bridgeEntry, { builtinBrowser: false, extension: true, unityBridge: false }) ?? "", /Unity の中から使う/);
      assert.deepEqual(appEntryTargets(bridgeEntry, { builtinBrowser: false, extension: true, unityBridge: false }), { target: "settings-unity-bridge" });

      const mcpEntry = APP_SEARCH_ENTRIES.find((e) => e.key === "setting:settings-ai-agent-config");
      assert.ok(mcpEntry);
      assert.match(appEntryNote(mcpEntry, { builtinBrowser: false, extension: true, mcpEnabled: false }) ?? "", /AI エージェント連携/);
      assert.deepEqual(appEntryTargets(mcpEntry, { builtinBrowser: false, extension: true, mcpEnabled: false }), { target: "settings-ai-agent" });
    },
  );

  const settingsNav = readFileSync("src/components/SettingsNav.tsx", "utf8");
  assert.match(settingsNav, /settings-rail-search-btn/);

  const agentPerms = readFileSync("src/pages/AgentPermissionsPage.tsx", "utf8");
  assert.match(agentPerms, /nav\?\.bar/);
});
