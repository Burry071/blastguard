const RATES: Record<string, number> = { US: 0.07, DE: 0.19, GB: 0.2 };

export function calculateTax(amount: number, region: string): number {
  const rate = RATES[region] ?? 0;
  return Math.round(amount * rate * 100) / 100;
}

export function taxRegions(): string[] {
  return Object.keys(RATES);
}

export function applyDiscount(
  amount: number,
  percent: number,
): number {
  return amount - (amount * percent) / 100;
}
