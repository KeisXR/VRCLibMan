/**
 * 画面上部の情報通知（`.banner.notice`）を時間で消すための純関数。
 * 失敗の帯（`.banner.error`）と `persist` を付けた通知は時間では消さない。
 * マウスが一定時間乗り続けた通知も、消去を取り消して×で閉じるまで残す。
 */

export interface NoticeAction {
  label: string;
  run: () => void;
}

/** 画面上部の情報通知。`id` は出すたびに増える連番。 */
export interface NoticeEntry {
  id: number;
  message: string;
  action?: NoticeAction;
  /** 失敗や注意を含む通知。時間では消さず、×で閉じるまで残す。 */
  persist?: boolean;
  /** 閉じる動きの途中。動きが終わったら取り除く。 */
  leaving?: boolean;
}

/** 失敗の帯。時間では消さない。 */
export interface ErrorEntry {
  id: number;
  message: string;
  /** 閉じる動きの途中。動きが終わったら取り除く。 */
  leaving?: boolean;
}

export interface NotifyOptions {
  /** true のときは時間で消さない（失敗件数や途中打ち切りを含む結果など）。 */
  persist?: boolean;
}

/** 通常の通知を出しておく時間（ミリ秒）。 */
export const NOTICE_DURATION_MS = 3000;
/** 操作ボタン付き通知（「元に戻す」「保存先を開く」など）を出しておく時間（ミリ秒）。 */
export const NOTICE_ACTION_DURATION_MS = 7000;
/** マウスがこの時間乗り続けたら、時間で消すのをやめる。 */
export const NOTICE_PIN_HOVER_MS = 1000;
/** マウスやフォーカスが離れたあと、最低限残す時間。 */
export const NOTICE_RESUME_MIN_MS = 1500;
/** 待機キューに保持する通知の上限。 */
export const MAX_QUEUED_NOTICES = 10;
/** 待機キューに保持するエラーの上限。 */
export const MAX_QUEUED_ERRORS = 5;

/** 通知を出しておく時間。操作ボタン付き通知は押し損ねないよう十分な猶予を持たせる。 */
export function noticeDuration(notice?: Pick<NoticeEntry, "action">): number {
  return notice?.action ? NOTICE_ACTION_DURATION_MS : NOTICE_DURATION_MS;
}

/** 上書きで失われると困る通知（操作ボタン付き・常駐通知）か。 */
export function isImportantNotice(entry: Pick<NoticeEntry, "action" | "persist">): boolean {
  return Boolean(entry.action) || entry.persist === true;
}

export interface BannerSlotState<T> {
  current: T | null;
  queue: T[];
}

/**
 * 新しい通知を追加する。直近の操作結果がすぐ読めるよう新しい通知を前面に出しつつ、
 * 表示中だった操作ボタン付き・常駐通知は失わないよう待機スタックへ退避する（表示スロットは 1 つに保つ）。
 */
export function enqueueNotice(
  state: BannerSlotState<NoticeEntry>,
  incoming: NoticeEntry,
): BannerSlotState<NoticeEntry> {
  if (!state.current || state.current.leaving || !isImportantNotice(state.current)) {
    return { current: incoming, queue: state.queue };
  }
  const queue = [state.current, ...state.queue].slice(0, MAX_QUEUED_NOTICES);
  return { current: incoming, queue };
}

/** 表示中の通知が取り除かれたとき、待機キューの先頭があれば次に出す。 */
export function advanceBanner<T extends Numbered>(
  state: BannerSlotState<T>,
  id: number,
): BannerSlotState<T> {
  if (!state.current || state.current.id !== id) return state;
  if (state.queue.length === 0) return { current: null, queue: state.queue };
  const [next, ...rest] = state.queue;
  return { current: next, queue: rest };
}

/**
 * 新しいエラーを追加する。直近の失敗をすぐ読めるよう新しいエラーを前面に出し、
 * 別の文言の未読エラーがあれば待機キューへ退避する。
 */
export function enqueueError(
  state: BannerSlotState<ErrorEntry>,
  incoming: ErrorEntry,
): BannerSlotState<ErrorEntry> {
  if (!state.current || state.current.leaving || state.current.message === incoming.message) {
    return { current: incoming, queue: state.queue };
  }
  const rest = state.queue.filter((item) => item.message !== incoming.message && item.message !== state.current!.message);
  const queue = [state.current, ...rest].slice(0, MAX_QUEUED_ERRORS);
  return { current: incoming, queue };
}

/** タイマーを止める理由。どれか1つでもあれば止まる。 */
export type NoticeHold = "hover" | "focus" | "inactive";

export interface NoticeClock {
  /** 消えるまでの残り時間（止まっている間は減らない）。 */
  remaining: number;
  /** 進んでいるときは進み始めた時刻、止まっているときは null。 */
  runningSince: number | null;
  holds: NoticeHold[];
  /** 消去を取り消した（マウスが乗り続けた）通知。時間では消えない。 */
  pinned: boolean;
}

export function startNoticeClock(duration: number, now: number, holds: NoticeHold[] = []): NoticeClock {
  const unique = [...new Set(holds)];
  return { remaining: duration, runningSince: unique.length ? null : now, holds: unique, pinned: false };
}

/** 今の残り時間。進んでいるときは経過分を引く。 */
export function noticeRemaining(clock: NoticeClock, now: number): number {
  if (clock.runningSince === null) return clock.remaining;
  return Math.max(0, clock.remaining - Math.max(0, now - clock.runningSince));
}

/** 止める理由を足す。最初の理由で残り時間を固定する。 */
export function holdNoticeClock(clock: NoticeClock, hold: NoticeHold, now: number): NoticeClock {
  if (clock.pinned || clock.holds.includes(hold)) return clock;
  return { ...clock, remaining: noticeRemaining(clock, now), runningSince: null, holds: [...clock.holds, hold] };
}

/**
 * 止める理由を外す。理由がなくなったら再開する。
 * マウスやフォーカスが離れた直後に消えないよう、残りは最低 NOTICE_RESUME_MIN_MS にする。
 */
export function releaseNoticeClock(clock: NoticeClock, hold: NoticeHold, now: number): NoticeClock {
  if (clock.pinned || !clock.holds.includes(hold)) return clock;
  const holds = clock.holds.filter((item) => item !== hold);
  if (holds.length) return { ...clock, holds };
  return { ...clock, remaining: Math.max(clock.remaining, NOTICE_RESUME_MIN_MS), runningSince: now, holds };
}

/** 消去を取り消す。以後は止める理由が外れても再開しない。 */
export function pinNoticeClock(clock: NoticeClock, now: number): NoticeClock {
  if (clock.pinned) return clock;
  return { ...clock, remaining: noticeRemaining(clock, now), runningSince: null, pinned: true };
}

/** 消えるまでのシークバー。`from` は通知を出しておく時間に対する残りの割合、`ms` はそこから 0 までの時間。 */
export interface NoticeTimer {
  from: number;
  ms: number;
  running: boolean;
}

/** シークバーの今の状態。消去を取り消した通知には出さない。 */
export function noticeTimer(clock: NoticeClock, now: number, duration: number = NOTICE_DURATION_MS): NoticeTimer | null {
  if (clock.pinned || duration <= 0) return null;
  const ms = noticeRemaining(clock, now);
  return { from: Math.min(1, Math.max(0, ms / duration)), ms, running: clock.runningSince !== null };
}

/** 時間切れか。止まっている間は消さない。 */
export function noticeExpired(clock: NoticeClock, now: number): boolean {
  return !clock.pinned && clock.runningSince !== null && noticeRemaining(clock, now) <= 0;
}

/** 連番付きの通知。古いタイマーが新しい通知を消さないよう、閉じるときは番号で照合する。 */
export interface Numbered {
  id: number;
}

export function dismissIfCurrent<T extends Numbered>(current: T | null, id: number): T | null {
  return current && current.id === id ? null : current;
}

/** 閉じる動きを始める。番号が違う・既に閉じ始めているときはそのまま。 */
export function leaveIfCurrent<T extends Numbered & { leaving?: boolean }>(current: T | null, id: number): T | null {
  return current && current.id === id && !current.leaving ? { ...current, leaving: true } : current;
}
