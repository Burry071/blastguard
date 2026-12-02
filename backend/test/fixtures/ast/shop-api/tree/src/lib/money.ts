export interface Money {
  amount: number;
  currency: string;
}

/** Formats a money value for display, e.g. "USD 12.50". */
export function formatMoney(value: Money): string {
  return `${value.currency} ${value.amount.toFixed(2)}`;
}

export function addMoney(a: Money, b: Money): Money {
  return { amount: a.amount + b.amount, currency: a.currency };
}

// TODO(shop): support rounding modes
export function parseMoney(text: string): Money {
  const [currency = "USD", amount = "0"] = text.split(" ");
  return { amount: Number(amount), currency };
}

export const ZERO: Money = { amount: 0, currency: "USD" };
