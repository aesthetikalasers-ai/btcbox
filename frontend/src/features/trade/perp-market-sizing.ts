import { addDecimalStrings, divideDecimalStrings, floorDecimalToStep, multiplyDecimalStrings } from "../../lib/decimal";

export function nonNegativeDecimal(value: number | string | null | undefined): string | null {
  if (typeof value === "number" && (!Number.isFinite(value) || value < 0)) return null;
  const text = typeof value === "number"
    ? value.toLocaleString("en-US", { useGrouping: false, maximumFractionDigits: 18 })
    : value ?? "";
  return text.length <= 128 && /^\d+(?:\.\d+)?$/.test(text) ? text : null;
}

/** Initial margin budget at the selected percentage of available USDT, after reserving taker fees. */
export function marginFromAllocation(balance: string, percent: number, reserveFactor: string): string {
  const budget = multiplyDecimalStrings(balance, String(percent));
  const denominator = multiplyDecimalStrings("100", reserveFactor);
  return budget && denominator ? divideDecimalStrings(budget, denominator, 2) ?? "" : "";
}

export function marketReserveFactor(leverage: number, fee: string | null): string | null {
  const leveredFee = fee === null ? undefined : multiplyDecimalStrings(String(leverage), fee);
  return leveredFee === undefined ? null : addDecimalStrings("1", leveredFee) ?? null;
}

/** Never round the submitted base-asset quantity above the entered margin. */
export function marketQuantityFromMargin(margin: string, leverage: number, mark: string, step: string): string {
  const amount = margin.replace(/^\./, "0.").replace(/\.$/, "");
  const notional = multiplyDecimalStrings(amount, String(leverage));
  const unrounded = notional ? divideDecimalStrings(notional, mark, 18) : undefined;
  return unrounded === undefined ? "" : floorDecimalToStep(unrounded, step);
}
