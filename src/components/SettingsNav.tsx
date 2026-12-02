import { useEffect, useRef, useState } from "react";
import {
  DEFAULT_SETTINGS_CATEGORY,
  SETTINGS_NAV_ITEMS,
  settingsNavEdges,
  settingsNavWheelDelta,
} from "../settingsNav";
import { useSettingsNav } from "../settingsNavContext";
import { GenreToggleIcon } from "./genreIcons";
import { NavIcon } from "./navIcons";
import { SettingsIcon } from "./settingsIcons";

const reducedMotion = () =>
  typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** 設定の検索欄。左サイドバーの「ライブラリ・設定を検索」と同じ部品（`.search`）。Esc で消す。 */
function SettingsSearch({ query, onQueryChange, className }: { query: string; onQueryChange: (value: string) => void; className: string }) {
  return (
    <div className={className}>
      <input
        className="search"
        type="search"
        aria-label="設定を検索"
        placeholder="設定を検索"
        value={query}
        onChange={(event) => onQueryChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape" && query) {
            event.preventDefault();
            onQueryChange("");
          }
        }}
      />
    </div>
  );
}

/**
 * 設定のカテゴリの列。アセット・ワールド・アバター詳細のジャンル列（`GenreRail`）と同じ部品で、
 * 左サイドバーの隣の 2 本目の列に置く（App.tsx）。開閉と幅もジャンル列と共通（`ui_genre_collapsed`・`ui_genre_width`）。
 * 閉じるとアイコンだけになり、検索欄は隠す。選んだカテゴリに `aria-current="location"` を付ける。
 */
export function SettingsRail({ collapsed, onToggle }: { collapsed: boolean; onToggle: () => void }) {
  const nav = useSettingsNav();
  const focusSearchOnExpand = useRef(false);
  const railRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!collapsed && focusSearchOnExpand.current) {
      focusSearchOnExpand.current = false;
      railRef.current?.querySelector<HTMLInputElement>(".settings-rail-search input")?.focus();
    }
  }, [collapsed]);

  if (!nav) return null;
  const { active, select, query, setQuery } = nav;
  const searching = query.trim().length > 0;
  const toggleLabel = collapsed ? "設定の項目を開く" : "設定の項目を閉じる";
  return (
    <aside ref={railRef} className={collapsed ? "genre-rail settings-rail collapsed" : "genre-rail settings-rail"} aria-label="設定の項目" data-collapsed={collapsed ? "true" : "false"}>
      <header className="genre-rail-head">
        <h2>設定</h2>
        <button
          type="button"
          className="genre-rail-toggle"
          aria-expanded={!collapsed}
          aria-controls="settings-rail-nav"
          aria-label={toggleLabel}
          title={toggleLabel}
          onClick={onToggle}
        >
          <GenreToggleIcon collapsed={collapsed} />
        </button>
      </header>
      {collapsed ? (
        <button
          type="button"
          className="genre-link settings-rail-search-btn"
          aria-label="設定を検索"
          title="設定を検索"
          onClick={() => {
            focusSearchOnExpand.current = true;
            onToggle();
          }}
        >
          <NavIcon name="search" />
          <span className="genre-link-label">設定を検索</span>
        </button>
      ) : (
        <SettingsSearch className="settings-rail-search" query={query} onQueryChange={setQuery} />
      )}
      <nav id="settings-rail-nav" className="genre-rail-nav" aria-label="設定の項目">
        {SETTINGS_NAV_ITEMS.map((item) => {
          const isCurrent = !searching && active === item.id;
          return (
            <button
              key={item.id}
              type="button"
              className={isCurrent ? "genre-link active" : "genre-link"}
              data-target={item.id}
              title={collapsed ? item.label : undefined}
              aria-current={isCurrent ? "location" : undefined}
              onClick={() => select(item.id)}
            >
              <SettingsIcon name={item.icon} />
              <span className="genre-link-label">{item.label}</span>
            </button>
          );
        })}
      </nav>
    </aside>
  );
}

/**
 * 2 本目の列が入らない狭い窓で、設定の本文の上に出す 1 行の帯と検索欄（アセットのジャンルのチップ帯と同じ場面）。
 * 横にスクロールし、選んだカテゴリに `aria-current="location"` を付ける。詳しくは docs/design/README.md の「設定のカテゴリ一覧」。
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
      {onQueryChange && <SettingsSearch className="settings-nav-search-wrap" query={query} onQueryChange={onQueryChange} />}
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
        {SETTINGS_NAV_ITEMS.map((item) => {
          const isCurrent = !searching && active === item.id;
          return (
            <button
              key={item.id}
              type="button"
              data-target={item.id}
              aria-current={isCurrent ? "location" : undefined}
              onClick={() => onSelect?.(item.id)}
            >
              <SettingsIcon name={item.icon} />
              <span>{item.label}</span>
            </button>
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
