import { formatMoney, type Money } from "../lib/money.js";
import { renderInvoice } from "../billing/invoice.js";

export function invoiceRoute(total: Money): string {
  return `${formatMoney(total)}\n${renderInvoice(total, "US")}`;
}
