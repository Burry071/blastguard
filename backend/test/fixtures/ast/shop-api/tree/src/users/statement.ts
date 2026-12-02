import { formatMoney, parseMoney } from "../lib/money.js";
import displayName, { type User } from "./profile.js";

export function statement(user: User, balance: string): string {
  return `${displayName(user)}: ${formatMoney(parseMoney(balance))}`;
}
