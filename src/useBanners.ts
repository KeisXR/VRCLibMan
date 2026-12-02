import { useCallback, useRef, useState } from "react";
import { topbarMotionEnabled } from "./topbarMotion";
import {
  advanceBanner,
  enqueueError,
  enqueueNotice,
  leaveIfCurrent,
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
    const entry: NoticeEntry = {
      id: ++serial.current,
      message,
      action: noticeAction(action),
      persist: options?.persist === true,
    };
    setNoticeSlot((state) => enqueueNotice(state, entry));
  }, []);
  const fail = useCallback((message: string) => {
    const entry: ErrorEntry = { id: ++serial.current, message };
    setErrorSlot((state) => enqueueError(state, entry));
  }, []);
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
    noticeQueueCount: noticeSlot.queue.length,
    error: errorSlot.current,
    errorQueueCount: errorSlot.queue.length,
    notify,
    fail,
    setError,
    dismissNotice,
    dismissError,
    removeNotice,
    removeError,
    runNoticeAction,
  };
}
