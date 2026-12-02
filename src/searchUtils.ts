import { GENRE_LABEL } from "./types";
import type { AvatarCard, ItemView } from "./types";

/**
 * 画面全体の検索・絞り込みで共通に使う正規化。
 * NFKC（全角英数・半角カナを統一）・大小文字無視・ひらがな→カタカナ寄せを行う。
 */
export function foldSearchText(text: string): string {
  return text
    .normalize("NFKC")
    .toLocaleLowerCase("ja")
    .replace(/[ぁ-ゖ]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 0x60));
}

/** 空白区切りの検索語を正規化して返す。空なら空配列。 */
export function searchTokens(query: string): string[] {
  return foldSearchText(query)
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0);
}

/** 正規化済みトークン列をすべて含むか（AND 検索）。 */
export function matchesSearchTokens(haystack: string, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return true;
  const text = foldSearchText(haystack);
  return tokens.every((token) => text.includes(token));
}

/** 生の検索文字列を空白区切り AND で照合する。空クエリは常に true。 */
export function matchesSearch(haystack: string, query: string): boolean {
  const tokens = searchTokens(query);
  if (tokens.length === 0) return true;
  return matchesSearchTokens(haystack, tokens);
}

export function avatarHaystack(card: AvatarCard): string {
  return [card.displayName, card.baseBodyName ?? "", ...card.aliases].join("\n");
}

export function productHaystack(item: ItemView): string {
  return [
    item.title,
    item.shop,
    item.descriptionSnippet,
    item.genre ? (GENRE_LABEL[item.genre] ?? item.genre) : "",
    item.boothId,
    ...(item.compatibleAvatars ?? []).map((avatar) => avatar.displayName),
  ].join("\n");
}

/** Empty queries match nothing here; the search page renders its hint state instead. */
export function filterAvatarsByQuery(cards: AvatarCard[], query: string): AvatarCard[] {
  const tokens = searchTokens(query);
  if (tokens.length === 0) return [];
  return cards.filter((card) => matchesSearchTokens(avatarHaystack(card), tokens));
}

/**
 * `fullTextIds` are products that Rust matched on the stored text, including the part of
 * the description after the card's first 500 characters. They are added to the card matches.
 */
export function filterProductsByQuery(items: ItemView[], query: string, fullTextIds?: ReadonlySet<string>): ItemView[] {
  const tokens = searchTokens(query);
  if (tokens.length === 0) return [];
  return items.filter((item) => fullTextIds?.has(item.boothId) || matchesSearchTokens(productHaystack(item), tokens));
}
