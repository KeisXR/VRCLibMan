import type { AvatarCard } from "./types";

/**
 * The rows of 「よく使うアバター」 in the sidebar: the saved ids, in the order they were added,
 * that name an avatar the user owns now. An id whose avatar is gone or no longer owned stays
 * saved and is only left out here, so it comes back if the avatar does.
 */
export function sidebarAvatarRows(ids: readonly string[], cards: readonly AvatarCard[]): AvatarCard[] {
  const owned = new Map<string, AvatarCard>();
  for (const card of cards) {
    if (card.owned) owned.set(card.id, card);
  }
  const rows: AvatarCard[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    const card = owned.get(id);
    if (!card || seen.has(id)) continue;
    seen.add(id);
    rows.push(card);
  }
  return rows;
}

/** Adds the avatar at the end, or takes it out. Ids that are not shown now are kept. */
export function toggleSidebarAvatar(ids: readonly string[], id: string): string[] {
  return ids.includes(id) ? ids.filter((existing) => existing !== id) : [...ids, id];
}

/** The avatars the picker offers: the owned ones, in the order the avatar list gives them. */
export function sidebarAvatarChoices(cards: readonly AvatarCard[]): AvatarCard[] {
  return cards.filter((card) => card.owned);
}

/**
 * The avatar whose sidebar row marks the current place, or null when 「アバター」 marks it.
 * `cards` is null until the avatar list has loaded; the saved ids decide until then, so the
 * mark does not jump from one row to the other while the app starts.
 */
export function sidebarAvatarCurrent(
  ids: readonly string[],
  cards: readonly AvatarCard[] | null,
  avatarId: string | null,
): string | null {
  if (!avatarId) return null;
  const listed = cards ? sidebarAvatarRows(ids, cards).some((card) => card.id === avatarId) : ids.includes(avatarId);
  return listed ? avatarId : null;
}

export function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

/** Narrowest width of the list the + button opens. */
export const SIDEBAR_PICKER_MIN_WIDTH = 232;
const PICKER_INSET = 10;
const PICKER_GAP = 6;
const PICKER_EDGE = 12;
const PICKER_MAX_HEIGHT = 420;
/** The search box and about five rows. With less room below the + button, the list opens upward. */
const PICKER_NEEDED = 208;

export interface SidebarPickerPlace {
  left: number;
  width: number;
  /** Set when the list opens downward. */
  top: number | null;
  /** Distance from the bottom of the window. Set when the list opens upward. */
  bottom: number | null;
  maxHeight: number;
}

/**
 * Where the list goes: under the + button and aligned with the sidebar's rows. It opens upward
 * when there is too little room below and more above.
 */
export function sidebarPickerPlace(
  anchor: { top: number; bottom: number; left: number },
  rail: { left: number; width: number } | null,
  viewHeight: number,
): SidebarPickerPlace {
  const left = Math.round(rail ? rail.left + PICKER_INSET : anchor.left);
  const width = Math.round(Math.max(SIDEBAR_PICKER_MIN_WIDTH, rail ? rail.width - PICKER_INSET * 2 : 0));
  const below = viewHeight - anchor.bottom - PICKER_GAP - PICKER_EDGE;
  const above = anchor.top - PICKER_GAP - PICKER_EDGE;
  const up = below < PICKER_NEEDED && above > below;
  const maxHeight = Math.round(Math.max(120, Math.min(PICKER_MAX_HEIGHT, up ? above : below)));
  return up
    ? { left, width, top: null, bottom: Math.round(viewHeight - anchor.top + PICKER_GAP), maxHeight }
    : { left, width, top: Math.round(anchor.bottom + PICKER_GAP), bottom: null, maxHeight };
}
