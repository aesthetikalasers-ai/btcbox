/** Full-width symbols and the common pair separators all refer to the same pair. */
export const normalizeMarketQuery = (value: string) =>
  value.normalize("NFKC").toUpperCase().replace(/[\s/_-]+/g, "");

export function positiveQuoteTurnover(value: unknown): number {
  const amount = typeof value === "string" || typeof value === "number" ? Number(value) : NaN;
  return Number.isFinite(amount) && amount > 0 ? amount : -1;
}
