import { openSettingsSection } from "./anchorScroll";

export interface KnowledgeJumpRequest {
  avatarId?: string;
  query?: string;
}

export const KNOWLEDGE_JUMP_EVENT = "vrclibman:knowledge-jump";

let pending: KnowledgeJumpRequest | null = null;

/** 設定「対応表を編集」を開き、指定アバターの選択または検索語を反映する。 */
export function openKnowledgeEditor(request: KnowledgeJumpRequest = {}) {
  pending = request;
  openSettingsSection("settings-knowledge");
  if (typeof window !== "undefined" && typeof CustomEvent === "function") {
    window.dispatchEvent(new CustomEvent(KNOWLEDGE_JUMP_EVENT, { detail: request }));
  }
}

export function consumePendingKnowledgeJump(): KnowledgeJumpRequest | null {
  const next = pending;
  pending = null;
  return next;
}
