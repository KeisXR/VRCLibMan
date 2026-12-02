import { isProgressEnded, othersLabel, progressJobMeta, type ProgressStrip } from "../progress";
import { topbarMotionEnabled, useExitPresence, useTopbarMotion } from "../topbarMotion";
import { ProgressTrack } from "../ui";

/**
 * 上部の進捗の帯。出るときは下の内容を滑らかに押し下げ、仕事が無くなったら最後の表示のまま薄れて詰まる
 * （速さは左サイドバーの開閉と同じ。`src/topbarMotion.ts`）。
 */
export function ProgressStripBar({
  strip,
  onCancel,
}: {
  strip: ProgressStrip | null;
  /** 中止可能な前面ジョブの中止操作。 */
  onCancel?: (job: string) => void;
}) {
  const shown = useExitPresence(strip, topbarMotionEnabled());
  if (!shown.value) return null;
  return <StripBody strip={shown.value} leaving={shown.leaving} onLeft={shown.onLeft} onCancel={onCancel} />;
}

function StripBody({
  strip,
  leaving,
  onLeft,
  onCancel,
}: {
  strip: ProgressStrip;
  leaving: boolean;
  onLeft: () => void;
  onCancel?: (job: string) => void;
}) {
  const motion = useTopbarMotion(leaving, onLeft);
  const meta = progressJobMeta(strip.entry.job);
  const canCancel = Boolean(meta.cancellable && !isProgressEnded(strip.entry) && onCancel);
  const hasTrailing = strip.others > 0 || Boolean(meta.href) || canCancel;
  return (
    <div {...motion} className="progress">
      {hasTrailing ? (
        <div className="progress-head">
          <p title={strip.entry.message}>{strip.entry.message}</p>
          <span className="progress-actions">
            {strip.others > 0 && <span className="progress-more">{othersLabel(strip.others)}</span>}
            {meta.href && meta.linkLabel && (
              <a className="progress-link" href={meta.href}>
                {meta.linkLabel}
              </a>
            )}
            {canCancel && (
              <button
                type="button"
                className="progress-cancel"
                onClick={() => onCancel?.(strip.entry.job)}
              >
                中止
              </button>
            )}
          </span>
        </div>
      ) : (
        <p>{strip.entry.message}</p>
      )}
      <ProgressTrack current={strip.entry.current} total={strip.entry.total} state={strip.entry.state} label={strip.entry.message} />
    </div>
  );
}
