import { addMoney, formatMoney, type Money } from "../lib/money.js";
import { log } from "../lib/logger.js";
import { calculateTax, taxRegions } from "../billing/tax.js";

export function checkout(items: Money[], region: string): string {
  if (!taxRegions().includes(region)) {
    log(`unsupported region ${region}`);
  }
  const subtotal = items.reduce(addMoney);
  const tax = calculateTax(subtotal.amount, region);
  return formatMoney({ amount: subtotal.amount + tax, currency: subtotal.currency });
}
