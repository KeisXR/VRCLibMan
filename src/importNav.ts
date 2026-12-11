/** 他画面・検索ジャンプからインポート画面のタブ・節を切り替えるためのイベント連携。 */
export const IMPORT_SELECT_EVENT = "vrclibman:import-select";

let pendingImportTarget: string | null = null;

export function selectImportTarget(id: string | null | undefined): string | null {
  if (!id) return null;
  pendingImportTarget = id;
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    const EventCtor = typeof CustomEvent === "function" ? CustomEvent : null;
    if (EventCtor) {
      window.dispatchEvent(new EventCtor(IMPORT_SELECT_EVENT, { detail: { target: id } }));
    }
  }
  return id;
}

export function consumePendingImportTarget(): string | null {
  const next = pendingImportTarget;
  pendingImportTarget = null;
  return next;
}

export function subscribeImportTarget(listener: (id: string) => void): () => void {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") {
    return () => {};
  }
  const onSelect = (event: Event) => {
    const target = (event as CustomEvent<{ target?: string }>).detail?.target;
    if (target) {
      pendingImportTarget = null;
      listener(target);
    }
  };
  window.addEventListener(IMPORT_SELECT_EVENT, onSelect);
  return () => window.removeEventListener(IMPORT_SELECT_EVENT, onSelect);
}
