import type { ReactNode } from "react";

export function SettingRow({
  id,
  label,
  badge,
  help,
  note,
  stacked = false,
  children,
}: {
  /** 検索の結果から移る先（`src/appSearchIndex.ts`）。 */
  id?: string;
  label: string;
  /** 項目名の横に添える短い状態・範囲バッジ。 */
  badge?: ReactNode;
  help?: ReactNode;
  /** 操作の結果や前提条件。help より大きく濃く出す（.note-strong）。 */
  note?: ReactNode;
  /** 選択肢のカードなど幅を使う操作を下段に全幅で並べる。 */
  stacked?: boolean;
  children: ReactNode;
}) {
  return (
    <div className={stacked ? "setting-row setting-row-stack" : "setting-row"} id={id}>
      <div className="setting-copy">
        <div className="setting-label-line">
          <strong>{label}</strong>
          {badge}
        </div>
        {help && <p>{help}</p>}
        {note && <p className="note-strong">{note}</p>}
      </div>
      <div className="setting-control">{children}</div>
    </div>
  );
}
