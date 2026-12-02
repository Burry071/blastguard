import { formatMoney, type Money } from "../lib/money.js";
import { calculateTax } from "./tax.js";

export function quote(price: Money, region: string): string {
  const tax = calculateTax(price.amount, region);
  return formatMoney({ amount: price.amount + tax, currency: price.currency });
}
