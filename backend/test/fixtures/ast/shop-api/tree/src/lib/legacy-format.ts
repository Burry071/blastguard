/** Pre-2020 number formatting. Superseded by formatMoney. */
export function legacyFormat(value: number): string {
  return value.toFixed(2);
}
