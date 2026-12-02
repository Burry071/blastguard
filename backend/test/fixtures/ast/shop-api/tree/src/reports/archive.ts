import { countStockLegacy } from "../inventory/stock.js";
import { archiveFormat } from "../lib/ghost.js";
import { calculateTax } from "../billing/tax.js";

export function archive(sku: string): string {
  return archiveFormat(countStockLegacy(sku)) + calculateTax(5);
}
