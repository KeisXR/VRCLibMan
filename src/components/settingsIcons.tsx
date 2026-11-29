/**
 * 設定画面のカテゴリ一覧用アイコン。左サイドバー（`navIcons.tsx`）とジャンル列（`genreIcons.tsx`）と同じ 18px グリッド・線幅 1.5・
 * `currentColor` で描き、ホバー・選択中・ダークモードに追従する。装飾なので `aria-hidden`。
 */
import type { ReactNode } from "react";

export type SettingsIconName =
  | "library"
  | "unity"
  | "startup"
  | "design"
  | "assetUpdates"
  | "booth"
  | "data"
  | "knowledge"
  | "debug";

const PATHS: Record<SettingsIconName, ReactNode> = {
  // フォルダ：ライブラリと保存先
  library: (
    <path d="M2.2 4.6c0-.7.5-1.2 1.2-1.2h3.4l1.5 1.7h6.3c.7 0 1.2.5 1.2 1.2v7.3c0 .7-.5 1.2-1.2 1.2H3.4c-.7 0-1.2-.5-1.2-1.2z" />
  ),
  // 立方体：Unity 連携
  unity: (
    <>
      <path d="M9 2.2 15 5.4v7.2L9 15.8 3 12.6V5.4z" />
      <path d="M3 5.4 9 8.6l6-3.2M9 8.6v7.2" />
    </>
  ),
  // 電源記号：起動と常駐
  startup: (
    <>
      <path d="M9 2.6v5.8" />
      <path d="M5.4 4.8a5.6 5.6 0 1 0 7.2 0" />
    </>
  ),
  // 画面枠と画像：デザイン（見出し画像）
  design: (
    <>
      <rect x="2.4" y="3.2" width="13.2" height="9.4" rx="1.8" />
      <path d="M6.2 15.2h5.6M9 12.6v2.6" />
    </>
  ),
  // 循環する矢印：アセットの更新
  assetUpdates: (
    <>
      <path d="M14.6 9A5.6 5.6 0 1 1 13 5.1" />
      <path d="M13.4 2.4v2.9h-2.9" />
    </>
  ),
  // 地球・ブラウザ：BOOTH の読み込み方
  booth: (
    <>
      <circle cx="9" cy="9" r="6.2" />
      <path d="M3 9h12M9 2.8a9 9 0 0 1 0 12.4M9 2.8a9 9 0 0 0 0 12.4" />
    </>
  ),
  // 情報マーク：アプリ情報とデータ
  data: (
    <>
      <circle cx="9" cy="9" r="6.2" />
      <path d="M9 8.2v3.6M9 5.8h.01" />
    </>
  ),
  // 一覧と結び付け：対応表を編集
  knowledge: (
    <>
      <path d="M3.2 4.8h11.6M3.2 9h11.6M3.2 13.2h7.4" />
    </>
  ),
  // コード記号：デバッグ
  debug: (
    <>
      <path d="m6.2 6.2-3 2.8 3 2.8M11.8 6.2l3 2.8-3 2.8M10.2 4.2l-2.4 9.6" />
    </>
  ),
};

export function SettingsIcon({ name }: { name: SettingsIconName }) {
  return (
    <svg className="nav-icon genre-icon" width="18" height="18" viewBox="0 0 18 18" aria-hidden="true" focusable="false">
      {PATHS[name]}
    </svg>
  );
}
