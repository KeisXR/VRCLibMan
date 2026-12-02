import { GENRE_FREE, GENRE_UNSET, genresForKind } from "./types";
import type { GenreKind, ItemView } from "./types";
import { matchesSearchTokens, searchTokens } from "./searchUtils";

export function genreHref(basePath: string, genre: string | null): string {
  return genre ? `${basePath}/${encodeURIComponent(genre)}` : basePath;
}

export function filterItems(items: ItemView[], filter: string): ItemView[] {
  const tokens = searchTokens(filter);
  if (tokens.length === 0) return items;
  return items.filter((item) =>
    matchesSearchTokens(
      [item.title, item.shop, item.boothId, ...(item.compatibleAvatars ?? []).map((avatar) => avatar.displayName)].join("\n"),
      tokens,
    ),
  );
}

export function selectedGenre(kind: GenreKind, genre: string | null): string | null {
  if (!genre) return null;
  if (genre === GENRE_UNSET || genre === GENRE_FREE) return genre;
  return genresForKind(kind).includes(genre) ? genre : null;
}
