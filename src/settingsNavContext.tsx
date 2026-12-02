import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
  DEFAULT_SETTINGS_CATEGORY,
  SETTINGS_SELECT_EVENT,
  consumePendingSettingsCategory,
  scrollParent,
  settingsCategoryForTarget,
  settingsSubpageExit,
} from "./settingsNav";

type BeforeLeaveGuard = () => Promise<boolean> | boolean;

/**
 * 設定画面の「今のカテゴリ」と設定内検索。カテゴリの列（App の 2 本目の列、`SettingsRail`）と
 * 設定画面の本文（`SettingsPage`）の両方が読むので、App が設定画面のあいだだけ置く。
 */
interface SettingsNavContextValue {
  active: string;
  /** カテゴリを選ぶ。検索を消し、閉じた `<details>` の節なら開き、本文を先頭へ戻す。 */
  select: (id: string) => void;
  query: string;
  setQuery: (value: string) => void;
  /** カテゴリを離れる前の確認フック。未保存の下書きがある間だけ登録する。 */
  setBeforeLeave: (guard: BeforeLeaveGuard | null) => void;
  /** 2 本目の列が入らない狭さ。本文の上に 1 行の帯を出す。 */
  bar: boolean;
}

const SettingsNavContext = createContext<SettingsNavContextValue | null>(null);

function scrollSettingsToTop() {
  const page = typeof document === "undefined" ? null : document.querySelector<HTMLElement>(".settings-page");
  const scroller = scrollParent(page);
  if (scroller) scroller.scrollTop = 0;
}

/**
 * 設定のサブ画面（`#/settings/agent-permissions` など）でもカテゴリの列は出ている。そこで列のカテゴリや
 * 検索を使ったら設定画面の本文へ戻す。戻さないと、列の選択だけが変わって画面はそのままになる。
 */
function leaveSettingsSubpage() {
  if (typeof window === "undefined") return;
  const next = settingsSubpageExit(window.location.hash);
  if (next) window.location.hash = next;
}

export function SettingsNavProvider({
  bar,
  subpageCategory,
  children,
}: {
  bar: boolean;
  /** サブページ（`#/settings/agent-permissions` など）を開いているときの対応カテゴリ。 */
  subpageCategory?: string;
  children: ReactNode;
}) {
  const [active, setActive] = useState<string>(() => subpageCategory ?? consumePendingSettingsCategory() ?? DEFAULT_SETTINGS_CATEGORY);
  const [query, setQuery] = useState("");
  const activeRef = useRef(active);
  activeRef.current = active;
  const beforeLeaveRef = useRef<BeforeLeaveGuard | null>(null);

  const setBeforeLeave = useCallback((guard: BeforeLeaveGuard | null) => {
    beforeLeaveRef.current = guard;
  }, []);

  useEffect(() => {
    if (subpageCategory) {
      setQuery("");
      setActive(subpageCategory);
    }
  }, [subpageCategory]);

  // ほかの画面・検索の結果から選ばれたカテゴリ（selectSettingsTarget）。開いている間に届いた分の保留は消す。
  useEffect(() => {
    const onSelectEvent = (event: Event) => {
      consumePendingSettingsCategory();
      const detail = (event as CustomEvent<{ category?: string; target?: string }>).detail;
      const next = detail?.category ?? settingsCategoryForTarget(detail?.target);
      if (!next) return;
      setQuery("");
      setActive(next);
      scrollSettingsToTop();
    };
    window.addEventListener(SETTINGS_SELECT_EVENT, onSelectEvent);
    return () => window.removeEventListener(SETTINGS_SELECT_EVENT, onSelectEvent);
  }, []);

  const select = useCallback((id: string) => {
    const apply = () => {
      leaveSettingsSubpage();
      setQuery("");
      setActive(id);
      const node = document.getElementById(id);
      if (node?.tagName === "DETAILS") node.setAttribute("open", "");
      scrollSettingsToTop();
    };
    const guard = beforeLeaveRef.current;
    if (guard && id !== activeRef.current) {
      void Promise.resolve(guard()).then((ok) => {
        if (ok) apply();
      });
      return;
    }
    apply();
  }, []);
  const search = useCallback((value: string) => {
    if (value.trim()) leaveSettingsSubpage();
    setQuery(value);
  }, []);

  const value = useMemo(
    () => ({ active, select, query, setQuery: search, setBeforeLeave, bar }),
    [active, select, query, search, setBeforeLeave, bar],
  );
  return <SettingsNavContext.Provider value={value}>{children}</SettingsNavContext.Provider>;
}

/** 設定画面の外では null。 */
export function useSettingsNav(): SettingsNavContextValue | null {
  return useContext(SettingsNavContext);
}

/**
 * 設定画面の本文用。App の外（テストで設定画面だけを描くとき）は自前の状態を持ち、
 * カテゴリの列が無いので本文の上に帯を出す。
 */
export function useSettingsNavOrLocal(): SettingsNavContextValue {
  const shared = useContext(SettingsNavContext);
  const [active, setActive] = useState<string>(DEFAULT_SETTINGS_CATEGORY);
  const [query, setQuery] = useState("");
  const activeRef = useRef(active);
  activeRef.current = active;
  const beforeLeaveRef = useRef<BeforeLeaveGuard | null>(null);
  const setBeforeLeave = useCallback((guard: BeforeLeaveGuard | null) => {
    beforeLeaveRef.current = guard;
  }, []);
  const select = useCallback((id: string) => {
    const apply = () => {
      setQuery("");
      setActive(id);
      const node = document.getElementById(id);
      if (node?.tagName === "DETAILS") node.setAttribute("open", "");
      scrollSettingsToTop();
    };
    const guard = beforeLeaveRef.current;
    if (guard && id !== activeRef.current) {
      void Promise.resolve(guard()).then((ok) => {
        if (ok) apply();
      });
      return;
    }
    apply();
  }, []);
  const local = useMemo(
    () => ({ active, select, query, setQuery, setBeforeLeave, bar: true }),
    [active, select, query, setBeforeLeave],
  );
  return shared ?? local;
}
