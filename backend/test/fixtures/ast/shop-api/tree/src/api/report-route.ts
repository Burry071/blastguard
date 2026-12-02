import { formatMoney, type Money } from "../lib/money.js";
import { summary } from "../reports/summary.js";

export function reportRoute(total: Money): string {
  return `${formatMoney(total)}\n${summary(total, "DE")}`;
}
