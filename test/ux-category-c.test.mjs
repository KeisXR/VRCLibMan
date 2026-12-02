import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createServer } from "vite";

function hexToRgb(hex) {
  const clean = hex.trim().replace(/^#/, "");
  return [
    parseInt(clean.slice(0, 2), 16) / 255,
    parseInt(clean.slice(2, 4), 16) / 255,
    parseInt(clean.slice(4, 6), 16) / 255,
  ];
}

function relativeLuminance(hex) {
  const [r, g, b] = hexToRgb(hex).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(a, b) {
  const l1 = relativeLuminance(a);
  const l2 = relativeLuminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function readRootToken(css, name) {
  const root = css.slice(css.indexOf(":root {"), css.indexOf("}", css.indexOf(":root {")));
  const match = root.match(new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6})`));
  assert.ok(match, `token ${name} found in :root`);
  return match[1].toLowerCase();
}

test("C3-1: light secondary and note text tokens meet WCAG AA and match docs/design/tokens.css", () => {
  const styles = readFileSync("src/styles.css", "utf8");
  const tokens = readFileSync("docs/design/tokens.css", "utf8");
  const secondary = readRootToken(styles, "--text-secondary");
  const note = readRootToken(styles, "--text-note");
  const bg = readRootToken(styles, "--bg");
  const surface = readRootToken(styles, "--surface");
  const sidebar = readRootToken(styles, "--sidebar");

  assert.equal(readRootToken(tokens, "--text-secondary"), secondary, "tokens.css matches --text-secondary");
  assert.equal(readRootToken(tokens, "--text-note"), note, "tokens.css matches --text-note");

  assert.ok(contrastRatio(secondary, surface) >= 4.5, `--text-secondary on --surface >= 4.5 (${contrastRatio(secondary, surface).toFixed(2)})`);
  assert.ok(contrastRatio(secondary, bg) >= 4.5, `--text-secondary on --bg >= 4.5 (${contrastRatio(secondary, bg).toFixed(2)})`);
  assert.ok(contrastRatio(secondary, sidebar) >= 4.5, `--text-secondary on --sidebar >= 4.5 (${contrastRatio(secondary, sidebar).toFixed(2)})`);
  assert.ok(contrastRatio(note, surface) >= 7.0, `--text-note on --surface >= 7.0 (${contrastRatio(note, surface).toFixed(2)})`);
  assert.ok(contrastRatio(note, bg) >= 7.0, `--text-note on --bg >= 7.0 (${contrastRatio(note, bg).toFixed(2)})`);
});

test("C1 & C3-2: controls, switches, segment controls, and status classes are unified across screens", () => {
  const styles = readFileSync("src/styles.css", "utf8");
  assert.match(styles, /\.switch-label input\[type="checkbox"\]\s*\{[^}]*width:\s*40px;[^}]*height:\s*20px;/, "WinUI 3 toggle applies globally");
  assert.doesNotMatch(styles, /\.projects-segment\b/, "legacy projects-segment replaced by .segment-control");
  assert.match(styles, /\.segment-control \.segment-button\[aria-pressed="true"\]/, "segment-control supports button mode");
  assert.match(styles, /\.badge\.attention\s*\{[^}]*background:\s*transparent;[^}]*color:\s*var\(--warn\)/, "attention badge uses outline + warn text without fill");
  assert.match(styles, /\.error-text[^{]*\{[^}]*color:\s*var\(--danger\)/, "error-text uses danger color");

  const importPage = readFileSync("src/pages/ImportPage.tsx", "utf8");
  assert.match(importPage, /className="button secondary"[\s\S]{0,240}さらに50件表示/, "load-more button uses button secondary");
  assert.match(importPage, /className="button secondary"[\s\S]{0,240}このファイルを移す/, "move-file button uses button secondary");
  assert.match(importPage, /<select className="select-control"/, "existing-file select has bordered class");

  const genreBrowser = readFileSync("src/components/GenreBrowser.tsx", "utf8");
  assert.match(genreBrowser, /className="button secondary"[\s\S]{0,240}もう一度読み込む/, "reload button uses button secondary");

  const unlinked = readFileSync("src/components/UnlinkedFiles.tsx", "utf8");
  assert.match(unlinked, /<select className="select-control"/, "unlinked-files select has bordered class");
});

test("C2: flat ImportPage, ChipBar overflow controls, TOC heading, dialog button order, and popover placement", async () => {
  const styles = readFileSync("src/styles.css", "utf8");
  assert.match(styles, /:is\(\.settings-page,\s*\.import-page\)\s*\.settings-section\s*\{/, "ImportPage shares flat settings-section layout");
  assert.match(styles, /\.chip-bar-more\.start\b/, "ChipBar renders start overflow arrow");
  assert.match(styles, /\.chip-bar-more\.end\b/, "ChipBar renders end overflow arrow");

  const chipBar = readFileSync("src/components/ChipBar.tsx", "utf8");
  assert.match(chipBar, /horizontalWheelDelta/, "ChipBar converts vertical wheel to horizontal scroll");
  assert.match(chipBar, /overflowEdges/, "ChipBar tracks start/end overflow edges");

  const genreColumn = readFileSync("src/components/GenreColumn.tsx", "utf8");
  assert.match(genreColumn, /heading="ジャンル目次"/, "AvatarGenreColumn labels itself as TOC");
  assert.match(genreColumn, /hint="見出しへ移動"/, "AvatarGenreColumn hints jump behavior");

  const editDialog = readFileSync("src/components/ProductEditDialog.tsx", "utf8");
  const footer = editDialog.slice(editDialog.lastIndexOf('<div className="row-actions">'));
  const saveIdx = footer.indexOf("保存");
  const cancelIdx = footer.indexOf("キャンセル");
  const ownIdx = footer.indexOf("所持アバターにする");
  assert.ok(saveIdx > 0 && cancelIdx > saveIdx && ownIdx > cancelIdx, "ProductEditDialog places Save before Cancel and Promote at far right");

  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const { popoverOpensUp } = await server.ssrLoadModule("/src/popoverPlacement.ts");
    assert.equal(popoverOpensUp({ top: 100, bottom: 132 }, 800, 260), false, "enough space below opens downward");
    assert.equal(popoverOpensUp({ top: 650, bottom: 682 }, 760, 260), true, "near bottom with space above flips upward");
    assert.equal(popoverOpensUp({ top: 80, bottom: 112 }, 200, 260), false, "when below has more room than above, stays downward");
  } finally {
    await server.close();
  }
});

test("C3-3 & C4: configureAllLabel distinguishes empty/manual/unreadable states and SettingsPage removes debug disclosure", async () => {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const { configureAllLabel } = await server.ssrLoadModule("/src/components/AgentClients.tsx");
    assert.equal(configureAllLabel(null), "確認中…");
    assert.equal(configureAllLabel([]), "検出されたエージェントはありません");
    assert.equal(
      configureAllLabel([{ id: "a", label: "A", installed: false, automatic: true, config: "none", skill: "none", verified: true, manual: "" }]),
      "検出されたエージェントはありません",
    );
    assert.equal(
      configureAllLabel([{ id: "a", label: "A", installed: true, automatic: false, config: "manual", skill: "unsupported", verified: true, manual: "" }]),
      "自動設定できるエージェントはありません",
    );
    assert.equal(
      configureAllLabel([{ id: "a", label: "A", installed: true, automatic: true, config: "unreadable", skill: "none", verified: true, manual: "" }]),
      "手動での確認が必要です",
    );
    assert.equal(
      configureAllLabel([{ id: "a", label: "A", installed: true, automatic: true, config: "current", skill: "current", verified: true, manual: "" }]),
      "見つかったエージェントは設定済み",
    );
    assert.equal(
      configureAllLabel([{ id: "a", label: "A", installed: true, automatic: true, config: "none", skill: "none", verified: true, manual: "" }]),
      "見つかった 1 件に設定",
    );
  } finally {
    await server.close();
  }

  const settingsPage = readFileSync("src/pages/SettingsPage.tsx", "utf8");
  assert.doesNotMatch(settingsPage, /実機未確認|未検証/, "internal verification memo removed from user UI");
  assert.match(settingsPage, /nav\.setBeforeLeave\(/, "SettingsPage guards leaving unsaved KnowledgeEditor");
  assert.match(settingsPage, /className="settings-status error-text"/, "save errors use error-text");

  const knowledgeEditor = readFileSync("src/components/KnowledgeEditor.tsx", "utf8");
  assert.match(knowledgeEditor, /手動保存/, "base body header marks manual save");
  assert.match(knowledgeEditor, /即時保存/, "base body member section marks immediate save");
});
