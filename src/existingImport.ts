import type { ExistingImportChoice, ExistingImportEntry } from "./api";

function choiceKey(choice: ExistingImportChoice): string {
  return JSON.stringify([choice.boothId, choice.variation, choice.filename]);
}

/**
 * 照合結果の一括選択。`range`（いまの絞り込み）のうち照合で一致した行だけに、まだ選ばれていない
 * 取り込める候補を割り当てる。要確認・候補なし・登録済みの行は選ばない（要確認は利用者が候補を選ぶ）。
 * 同じ配布ファイルを 2 行に割り当てないよう、`all` の選択済みの行が使っている候補は飛ばす。
 */
export function selectMatchedExisting(
  all: readonly ExistingImportEntry[],
  range: readonly ExistingImportEntry[],
  selected: Readonly<Record<string, number>>,
): Record<string, number> {
  const next = { ...selected };
  const taken = new Set<string>();
  for (const entry of all) {
    const index = next[entry.path];
    const chosen = index != null ? entry.choices[index] : undefined;
    if (chosen) taken.add(choiceKey(chosen));
  }
  for (const entry of range) {
    if (entry.status !== "matched" || next[entry.path] != null) continue;
    const index = entry.choices.findIndex(
      (choice) =>
        !choice.registered &&
        (choice.sizeBytes == null || choice.sizeBytes === entry.size) &&
        !taken.has(choiceKey(choice)),
    );
    if (index < 0) continue;
    next[entry.path] = index;
    taken.add(choiceKey(entry.choices[index]!));
  }
  return next;
}
