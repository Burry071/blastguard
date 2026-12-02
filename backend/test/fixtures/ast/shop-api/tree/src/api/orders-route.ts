import { formatMoney } from "../lib/money.js";
import { checkout } from "../orders/checkout.js";

export function ordersRoute(region: string): string {
  return formatMoney({ amount: 1, currency: "USD" }) + checkout([], region);
}
