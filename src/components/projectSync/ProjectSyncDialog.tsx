import { useEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useModalFocus } from "../../keyboard";

/**
 * 「プロジェクト同期」で開く確認・操作ダイアログの共通枠。
 * 重ね表示（`.preview-overlay.unity-open-overlay`）の上に `.panel.project-sync-dialog` を置き、
 * Tab の閉じ込め・フォーカス復帰・Esc / 背景クリック閉じを揃える。
 */
export function ProjectSyncDialog({
  id,
  titleId,
  title,
  size = "default",
  busy = false,
  canClose = true,
  onClose,
  footer,
  children,
}: {
  id: string;
  titleId: string;
  title: string;
  size?: "compact" | "default" | "wide";
  busy?: boolean;
  canClose?: boolean;
  onClose: () => void;
  footer?: ReactNode;
  children: ReactNode;
}) {
  const panelRef = useRef<HTMLElement>(null);
  useModalFocus(panelRef);

  useEffect(() => {
    panelRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || !canClose) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [canClose, onClose]);

  if (typeof document === "undefined") return null;

  const sizeClass = size === "compact" ? " is-compact" : size === "wide" ? " is-wide" : "";

  return createPortal(
    <div
      className="preview-overlay unity-open-overlay project-sync-dialog-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && canClose) onClose();
      }}
    >
      <section
        ref={panelRef}
        id={id}
        className={`panel project-sync-dialog${sizeClass}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-busy={busy || undefined}
        tabIndex={-1}
      >
        <div className="project-sync-dialog-head">
          <h2 id={titleId}>{title}</h2>
          <button
            className="banner-close project-sync-dialog-close"
            type="button"
            aria-label="閉じる"
            title="閉じる"
            disabled={!canClose}
            onClick={onClose}
          >
            <span aria-hidden="true">×</span>
          </button>
        </div>
        <div className="project-sync-dialog-body">{children}</div>
        {footer && <div className="project-sync-dialog-foot">{footer}</div>}
      </section>
    </div>,
    document.body,
  );
}
