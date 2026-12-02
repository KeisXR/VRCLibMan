import { api } from "./api";
import type { ProductEditView } from "./types";
import { errorText } from "./ui";

/** `ProductEditView` からアプリ内の該当商品画面のハッシュを組み立てる。 */
export function productRouteFromEditView(
  view: Pick<ProductEditView, "boothId" | "category" | "linkedAvatarIds">,
): string {
  if (view.category === "avatar" && view.linkedAvatarIds[0]) {
    return `#/avatar/${encodeURIComponent(view.linkedAvatarIds[0])}`;
  }
  if (view.category === "world") {
    return `#/worlds/item/${encodeURIComponent(view.boothId)}`;
  }
  if (view.category) {
    return `#/assets/item/${encodeURIComponent(view.boothId)}`;
  }
  return `#/import/item/${encodeURIComponent(view.boothId)}`;
}

/** boothId から該当商品の画面（アバター詳細 / アセット / ワールド / 商品管理）へ移動する。 */
export async function openProductByBoothId(
  boothId: string,
  fail?: (message: string) => void,
): Promise<void> {
  const id = boothId.trim();
  if (!id) return;
  try {
    const view = await api.productForEdit(id);
    window.location.hash = productRouteFromEditView(view);
  } catch (err) {
    if (fail) fail(errorText(err));
    else window.location.hash = `#/import/item/${encodeURIComponent(id)}`;
  }
}
