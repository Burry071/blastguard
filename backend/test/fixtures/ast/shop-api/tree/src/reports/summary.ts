import { formatMoney, type Money } from "../lib/money.js";
import { legacyFormat } from "../lib/legacy-format";
import * as tax from "../billing/tax.js";

export function summary(total: Money, region: string): string {
  const owed = tax.calculateTax(total.amount, region);
  return `${formatMoney(total)} owes ${legacyFormat(owed)}`;
}
