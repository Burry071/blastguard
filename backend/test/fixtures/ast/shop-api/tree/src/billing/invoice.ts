import { formatMoney, type Money } from "../lib/money.js";
import { legacyFormat } from "../lib/legacy-format.js";
import { calculateTax } from "./tax.js";

export function renderInvoice(total: Money, region: string): string {
  const tax = calculateTax(total.amount, region);
  return `${formatMoney(total)} (tax ${legacyFormat(tax)})`;
}
