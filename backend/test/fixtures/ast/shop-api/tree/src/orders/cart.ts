import { addMoney, formatMoney, ZERO, type Money } from "../lib/money.js";
import { applyDiscount } from "../billing/tax.js";

export function cartTotal(items: Money[]): string {
  const subtotal = items.reduce(addMoney, ZERO);
  return formatMoney({ amount: applyDiscount(subtotal.amount, 10), currency: subtotal.currency });
}
