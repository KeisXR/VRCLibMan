import { Fragment, useEffect, useRef, useState } from "react";
import {
  DEFAULT_SETTINGS_CATEGORY,
  SETTINGS_NAV_ITEMS,
  settingsNavEdges,
  settingsNavWheelDelta,
} from "../settingsNav";
import { SettingsIcon } from "./settingsIcons";

const reducedMotion = () =>
  typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * 設定のカテゴリ一覧と設定内検索。
 * 広い幅では左の縦の列、設定ページが 800px 以下では上に固定した1行の帯になる（styles.css）。
 * 選んだカテゴリに `aria-current="location"` を付ける。詳しくは docs/design/README.md の「設定画面」。
 */
export function SettingsNav({
  active = DEFAULT_SETTINGS_CATEGORY,
  onSelect,
  query = "",
  onQueryChange,
}: {
  active?: string;
  onSelect?: (id: string) => void;
  query?: string;
  onQueryChange?: (value: string) => void;
}) {
  const navRef = useRef<HTMLElement>(null);
  // 帯が横にあふれているとき、どちら側に続きがあるか。端の「‹」「›」とぼかしで示す。
  const [edges, setEdges] = useState({ start: false, end: false });

  const updateEdges = () => {
    const nav = navRef.current;
    if (!nav) return;
    const bar = typeof window.getComputedStyle === "function" && window.getComputedStyle(nav).flexDirection === "row";
    const next = settingsNavEdges(bar, nav);
    setEdges((current) => (current.start === next.start && current.end === next.end ? current : next));
  };

  useEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    const layout = nav.closest<HTMLElement>(".settings-layout");
    let frame = 0;
    const measure = () => {
      frame = 0;
      const pane = nav.closest<HTMLElement>(".settings-nav-pane") ?? nav;
      layout?.style.setProperty("--settings-nav-h", `${Math.ceil(pane.getBoundingClientRect().height)}px`);
      updateEdges();
    };
    const raf =
      typeof window.requestAnimationFrame === "function"
        ? window.requestAnimationFrame.bind(window)
        : (run: () => void) => window.setTimeout(run, 16);
    const schedule = () => {
      if (!frame) frame = raf(measure);
    };
    nav.addEventListener("scroll", updateEdges, { passive: true });
    window.addEventListener("resize", schedule);
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(schedule) : null;
    observer?.observe(nav);
    if (layout) observer?.observe(layout);
    schedule();
    return () => {
      nav.removeEventListener("scroll", updateEdges);
      window.removeEventListener("resize", schedule);
      observer?.disconnect();
      if (frame) {
        if (typeof window.cancelAnimationFrame === "function") window.cancelAnimationFrame(frame);
        else window.clearTimeout(frame);
      }
    };
  }, []);

  // 横にあふれた帯の上のホイールは、ページを縦に動かさず帯だけを横に動かす。
  // React の onWheel は passive で preventDefault できないので、直接登録する。
  useEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    const onWheel = (event: WheelEvent) => {
      if (typeof window.getComputedStyle === "function") {
        const overflow = window.getComputedStyle(nav).overflowX;
        if (overflow !== "auto" && overflow !== "scroll") return;
      }
      const delta = settingsNavWheelDelta(event, nav);
      if (delta === null) return;
      event.preventDefault();
      nav.scrollLeft += delta;
    };
    nav.addEventListener("wheel", onWheel, { passive: false });
    return () => nav.removeEventListener("wheel", onWheel);
  }, []);

  // 帯が横にあふれているとき、選択中のカテゴリを帯の中で見える位置へ寄せる。
  useEffect(() => {
    const nav = navRef.current;
    const button = nav?.querySelector<HTMLElement>(`[data-target="${active}"]`);
    if (!nav || !button || nav.scrollWidth <= nav.clientWidth) return;
    const left = button.offsetLeft - nav.offsetLeft;
    const right = left + button.offsetWidth;
    if (left < nav.scrollLeft || right > nav.scrollLeft + nav.clientWidth) {
      const goal = Math.max(0, left - (nav.clientWidth - button.offsetWidth) / 2);
      if (typeof nav.scrollTo === "function") {
        nav.scrollTo({ left: goal, behavior: reducedMotion() ? "instant" : "smooth" });
      } else {
        nav.scrollLeft = goal;
      }
    }
  }, [active]);

  const page = (direction: 1 | -1) => {
    const nav = navRef.current;
    if (!nav) return;
    const left = nav.scrollLeft + direction * Math.max(80, nav.clientWidth * 0.7);
    if (typeof nav.scrollTo === "function") {
      nav.scrollTo({ left, behavior: reducedMotion() ? "instant" : "smooth" });
    } else {
      nav.scrollLeft = left;
    }
  };

  const searching = query.trim().length > 0;

  return (
    <div className="settings-nav-pane">
      {onQueryChange && (
        <div className="settings-nav-search-wrap">
          <svg
            className="settings-nav-search-icon"
            width="15"
            height="15"
            viewBox="0 0 18 18"
            aria-hidden="true"
            focusable="false"
          >
            <circle cx="8" cy="8" r="4.6" />
            <path d="m11.5 11.5 3.8 3.8" />
          </svg>
          <input
            type="search"
            className="settings-nav-search"
            aria-label="設定を検索"
            placeholder="設定を検索…"
            value={query}
            onChange={(event) => onQueryChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && query) {
                event.preventDefault();
                onQueryChange("");
              }
            }}
          />
          {query && (
            <button
              type="button"
              className="settings-nav-search-clear"
              aria-label="検索をクリア"
              onClick={() => onQueryChange("")}
            >
              ×
            </button>
          )}
        </div>
      )}
      <nav
        className="settings-nav"
        aria-label="設定の項目"
        ref={navRef}
        data-more-start={edges.start ? "" : undefined}
        data-more-end={edges.end ? "" : undefined}
      >
        <button
          className="settings-nav-more start"
          type="button"
          tabIndex={-1}
          aria-label="前の項目を表示"
          hidden={!edges.start}
          onClick={() => page(-1)}
        >
          <span aria-hidden="true">‹</span>
        </button>
        {SETTINGS_NAV_ITEMS.map((item, index) => {
          const prev = index > 0 ? SETTINGS_NAV_ITEMS[index - 1] : null;
          const isCurrent = !searching && active === item.id;
          return (
            <Fragment key={item.id}>
              {prev && prev.group !== item.group && <span className="settings-nav-sep" aria-hidden="true" />}
              <button
                type="button"
                data-target={item.id}
                aria-current={isCurrent ? "location" : undefined}
                onClick={() => onSelect?.(item.id)}
              >
                <SettingsIcon name={item.icon} />
                <span>{item.label}</span>
              </button>
            </Fragment>
          );
        })}
        <button
          className="settings-nav-more end"
          type="button"
          tabIndex={-1}
          aria-label="続きの項目を表示"
          hidden={!edges.end}
          onClick={() => page(1)}
        >
          <span aria-hidden="true">›</span>
        </button>
      </nav>
    </div>
  );
}
