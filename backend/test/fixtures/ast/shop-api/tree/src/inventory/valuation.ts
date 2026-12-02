import { formatMoney, parseMoney } from "../lib/money.js";
import { countStock } from "./stock.js";

export function valuation(sku: string, unitPrice: string): string {
  const unit = parseMoney(unitPrice);
  return formatMoney({ amount: unit.amount * countStock(sku), currency: unit.currency });
}
