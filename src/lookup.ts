/**
 * 表の自前の項目だけを引く。キーがプロジェクトのファイル・同期相手・商品データから来るとき、
 * `constructor` や `__proto__` のような名前で Object.prototype の関数やオブジェクトを拾い、
 * 描画中に落ちないようにする。
 */
export function ownValue<T>(table: Readonly<Record<string, T>> | null | undefined, key: unknown): T | undefined {
  if (!table || typeof key !== "string" || !Object.prototype.hasOwnProperty.call(table, key)) return undefined;
  return table[key];
}

/** ownValue のうち、文字列の値だけを返す。 */
export function ownString(table: Readonly<Record<string, unknown>> | null | undefined, key: unknown): string | undefined {
  const value = ownValue(table, key);
  return typeof value === "string" ? value : undefined;
}
