import { useCallback, useRef, useState } from "react";
import { topbarMotionEnabled } from "./topbarMotion";
import {
  advanceBanner,
  enqueueError,
  enqueueNotice,
  leaveIfCurrent,
  liveQueueCount,
  noticeExpiry,
  resolveError,
  type BannerSlotState,
  type ErrorEntry,
  type NoticeAction,
  type NoticeEntry,
  type NotifyOptions,
} from "./notice";

/** 関数だけを渡したときは、これまでどおり「元に戻す」として出す。 */
export function noticeAction(action?: NoticeAction | (() => void)): NoticeAction | undefined {
  if (!action) return undefined;
  if (typeof action === "function") return { label: "元に戻す", run: action };
  return action;
}

const EMPTY_NOTICE_SLOT: BannerSlotState<NoticeEntry> = { current: null, queue: [] };
const EMPTY_ERROR_SLOT: BannerSlotState<ErrorEntry> = { current: null, queue: [] };

/**
 * 画面上部の情報通知と失敗の帯の状態。
 * - 情報通知と失敗の帯は互いに独立したスロットで保持し、`notify()` と `fail()` が相手を消さない。
 *   やり直しが成功したときは、呼び出し側が `resolveFailure()` で同じ失敗の帯を片付ける。
 * - 表示スロットは各 1 行ずつに抑え、操作ボタン付き・常駐通知や連続エラーは待機キューで受け継ぐ。
 * - 出すたびに連番を振り、閉じるときは番号で照合するので、古いタイマーや古い×が新しい表示を消さない。
 */
export function useBanners() {
  const [noticeSlot, setNoticeSlot] = useState<BannerSlotState<NoticeEntry>>(EMPTY_NOTICE_SLOT);
  const [errorSlot, setErrorSlot] = useState<BannerSlotState<ErrorEntry>>(EMPTY_ERROR_SLOT);
  const serial = useRef(0);
  const setError = useCallback((message: string | null) => {
    if (message === null) {
      setErrorSlot(EMPTY_ERROR_SLOT);
      return;
    }
    const entry: ErrorEntry = { id: ++serial.current, message };
    setErrorSlot((state) => enqueueError(state, entry));
  }, []);
  const notify = useCallback((message: string, action?: NoticeAction | (() => void), options?: NotifyOptions) => {
    const now = Date.now();
    const extraActions = options?.extraActions?.length ? options.extraActions : undefined;
    const entry: NoticeEntry = {
      id: ++serial.current,
      message,
      action: noticeAction(action),
      ...(extraActions ? { extraActions } : {}),
      persist: options?.persist === true,
    };
    entry.expiresAt = noticeExpiry(entry, now);
    setNoticeSlot((state) => enqueueNotice(state, entry, now));
  }, []);
  const fail = useCallback((message: string) => {
    const entry: ErrorEntry = { id: ++serial.current, message };
    setErrorSlot((state) => enqueueError(state, entry));
  }, []);
  /** やり直しが成功したときなど、同じ文言の失敗の帯を片付ける。 */
  const resolveFailure = useCallback(
    (message: string) => setErrorSlot((state) => resolveError(state, message, topbarMotionEnabled())),
    [],
  );
  const dismissNotice = useCallback(
    (id: number) =>
      setNoticeSlot((state) =>
        topbarMotionEnabled()
          ? { current: leaveIfCurrent(state.current, id), queue: state.queue }
          : advanceBanner(state, id),
      ),
    [],
  );
  const dismissError = useCallback(
    (id: number) =>
      setErrorSlot((state) =>
        topbarMotionEnabled()
          ? { current: leaveIfCurrent(state.current, id), queue: state.queue }
          : advanceBanner(state, id),
      ),
    [],
  );
  const removeNotice = useCallback((id: number) => setNoticeSlot((state) => advanceBanner(state, id)), []);
  const removeError = useCallback((id: number) => setErrorSlot((state) => advanceBanner(state, id)), []);
  const runNoticeAction = useCallback(
    (entry: NoticeEntry) => {
      dismissNotice(entry.id);
      entry.action?.run();
    },
    [dismissNotice],
  );
  return {
    notice: noticeSlot.current,
    noticeQueueCount: liveQueueCount(noticeSlot.queue, Date.now()),
    error: errorSlot.current,
    errorQueueCount: errorSlot.queue.length,
    notify,
    fail,
    resolveFailure,
    setError,
    dismissNotice,
    dismissError,
    removeNotice,
    removeError,
    runNoticeAction,
  };
}
