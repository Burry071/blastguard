import { addMoney, formatMoney, type Money } from "../lib/money.js";
import { legacyFormat } from "../lib/legacy-format.js";
import { log } from "../lib/logger.js";

export function refund(original: Money, fee: Money): string {
  const net = addMoney(original, { amount: -fee.amount, currency: fee.currency });
  log(`refunding ${formatMoney(net)} after fee ${legacyFormat(fee.amount)}`);
  return formatMoney(net);
}
