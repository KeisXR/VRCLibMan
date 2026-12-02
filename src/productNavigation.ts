import { api } from "./api";
import { libraryHref } from "./purchases";
import type { PurchaseLibraryLink } from "./types";
import { errorText } from "./ui";

/**
 * 商品の画面のハッシュ。行き先は Rust（`purchases::library_link`）が決め、ここはそれを URL にするだけ。
 * 行き先が無い商品（除外中・分類未定・アバター本体が決まらない・ライブラリに無い）は商品の管理で開く。
 */
export function productRoute(boothId: string, link: PurchaseLibraryLink | null): string {
  return (link && libraryHref(link, boothId)) ?? `#/import/item/${encodeURIComponent(boothId)}`;
}

/** boothId から該当商品の画面（アバター詳細 / アセット / ワールド / 商品の管理）へ移動する。 */
export async function openProductByBoothId(
  boothId: string,
  fail?: (message: string) => void,
): Promise<void> {
  const id = boothId.trim();
  if (!id) return;
  try {
    window.location.hash = productRoute(id, await api.productLibraryLink(id));
  } catch (err) {
    if (fail) fail(errorText(err));
    else window.location.hash = productRoute(id, null);
  }
}
