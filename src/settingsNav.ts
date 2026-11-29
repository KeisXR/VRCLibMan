import { horizontalWheelDelta, overflowEdges } from "./scrollEdges";
import type { SettingsIconName } from "./components/settingsIcons";

export interface SettingsNavItem {
  id: string;
  label: string;
  icon: SettingsIconName;
}

/** 設定画面のカテゴリ一覧。id は他の画面からの移動先でもあるので変えない。 */
export const SETTINGS_NAV_ITEMS: ReadonlyArray<SettingsNavItem> = [
  { id: "settings-library", label: "ライブラリ", icon: "library" },
  { id: "settings-booth", label: "BOOTH", icon: "booth" },
  { id: "settings-asset-updates", label: "アセットの更新", icon: "assetUpdates" },
  { id: "settings-unity", label: "Unity", icon: "unity" },
  { id: "settings-startup", label: "起動と常駐", icon: "startup" },
  { id: "settings-design", label: "デザイン", icon: "design" },
  { id: "settings-knowledge", label: "対応表を編集", icon: "knowledge" },
  { id: "settings-data", label: "アプリ情報とデータ", icon: "data" },
  { id: "settings-debug", label: "デバッグ", icon: "debug" },
];

export const DEFAULT_SETTINGS_CATEGORY = SETTINGS_NAV_ITEMS[0].id;

/** 他画面・検索ジャンプから設定のカテゴリを切り替えるためのカスタムイベント名。 */
export const SETTINGS_SELECT_EVENT = "vrclibman:settings-select";

const TARGET_CATEGORY_PREFIXES: ReadonlyArray<readonly [string, string]> = [
  ["settings-library", "settings-library"],
  ["settings-remote", "settings-library"],
  ["settings-route", "settings-library"],
  ["settings-unity", "settings-unity"],
  ["settings-ai-agent", "settings-unity"],
  ["settings-startup", "settings-startup"],
  ["settings-background", "settings-startup"],
  ["settings-launch-at-login", "settings-startup"],
  ["settings-design", "settings-design"],
  ["settings-avatar-hero", "settings-design"],
  ["settings-asset-updates", "settings-asset-updates"],
  ["settings-booth", "settings-booth"],
  ["settings-extension-pairing", "settings-booth"],
  ["settings-browser-", "settings-booth"],
  ["settings-force-dark", "settings-booth"],
  ["settings-auto-register", "settings-booth"],
  ["settings-clear-browser-data", "settings-booth"],
  ["settings-data", "settings-data"],
  ["settings-help", "settings-data"],
  ["settings-version", "settings-data"],
  ["settings-license", "settings-data"],
  ["settings-check-update-on-startup", "settings-data"],
  ["settings-app-update", "settings-data"],
  ["settings-device-name", "settings-data"],
  ["settings-catalog", "settings-data"],
  ["settings-privacy", "settings-data"],
  ["settings-knowledge", "settings-knowledge"],
  ["settings-debug", "settings-debug"],
  ["settings-classification-feedback", "settings-debug"],
  ["settings-maintenance", "settings-debug"],
];

/** 設定内の要素 id（節または行）から、属するカテゴリの id を返す。見つからなければ null。 */
export function settingsCategoryForTarget(id: string | null | undefined): string | null {
  if (!id) return null;
  if (SETTINGS_NAV_ITEMS.some((item) => item.id === id)) return id;
  for (const [prefix, category] of TARGET_CATEGORY_PREFIXES) {
    if (id.startsWith(prefix)) return category;
  }
  if (typeof document !== "undefined") {
    const node = document.getElementById(id);
    const parent = node?.closest<HTMLElement>("[data-settings-category]");
    const attr = parent?.getAttribute("data-settings-category");
    if (attr && SETTINGS_NAV_ITEMS.some((item) => item.id === attr)) return attr;
  }
  return null;
}

let pendingSettingsCategory: string | null = null;

/** 設定画面が開く前・開いている最中のどちらからでも、指定 id の属するカテゴリを選ぶ。 */
export function selectSettingsTarget(id: string | null | undefined): string | null {
  const category = settingsCategoryForTarget(id);
  if (!category) return null;
  pendingSettingsCategory = category;
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    const EventCtor = typeof CustomEvent === "function" ? CustomEvent : null;
    if (EventCtor) {
      window.dispatchEvent(new EventCtor(SETTINGS_SELECT_EVENT, { detail: { category, target: id } }));
    }
  }
  return category;
}

/** 設定のサブ画面（`#/settings/<名前>`）にいるときだけ、設定画面の本文のハッシュを返す。 */
export function settingsSubpageExit(hash: string): string | null {
  return /^#\/settings\/[^/]/.test(hash) ? "#/settings" : null;
}

/** 画面のマウント時に保留中のカテゴリがあれば取り出して返す。 */
export function consumePendingSettingsCategory(): string | null {
  const next = pendingSettingsCategory;
  pendingSettingsCategory = null;
  return next;
}

/**
 * スクロール位置から「今いるカテゴリ」を決める（縦一覧やテスト向けの補助）。
 * `tops` は各節の上端（スクロール領域の上端からの距離、px）で、画面の並び順。
 * 上端が `threshold` より上にある最後の節を選ぶ。末尾までスクロールしたときは最後の節にする。
 */
export function activeSettingsSection(
  tops: ReadonlyArray<{ id: string; top: number }>,
  threshold: number,
  atBottom: boolean,
): string | null {
  if (!tops.length) return null;
  if (atBottom) return tops[tops.length - 1].id;
  let active = tops[0].id;
  for (const { id, top } of tops) {
    if (top <= threshold) active = id;
    else break;
  }
  return active;
}

/** 縦にスクロールする最も近い祖先。無ければ文書全体。 */
export function scrollParent(node: HTMLElement | null): HTMLElement | null {
  if (typeof window.getComputedStyle === "function") {
    for (let current = node?.parentElement ?? null; current; current = current.parentElement) {
      const overflow = window.getComputedStyle(current).overflowY;
      if (overflow === "auto" || overflow === "scroll") return current;
    }
  }
  return null;
}

/** 横にあふれたカテゴリの帯の上でのホイール（`scrollEdges.ts` の `horizontalWheelDelta`）。 */
export const settingsNavWheelDelta = horizontalWheelDelta;

/** 1行の帯のどちら側に続きがあるか（`scrollEdges.ts` の `overflowEdges`）。縦の列では両方 false。 */
export const settingsNavEdges = overflowEdges;
