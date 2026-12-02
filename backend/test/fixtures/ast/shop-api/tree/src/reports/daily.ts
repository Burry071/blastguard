import { formatMoney, type Money } from "../lib/money.js";
import { calculateTax } from "../billing/tax.js";

export function daily(totals: Money[], ...taxArgs: [number, string]): string {
  const dayTax = calculateTax(...taxArgs);
  return totals.map(formatMoney).join(", ") + ` +${dayTax}`;
}
