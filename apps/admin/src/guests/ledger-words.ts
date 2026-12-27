import { formatNumber } from "../format.js";
import type { LedgerEntry } from "../types.js";

/** "1 stamp", "500 points". */
export function amountOf(amount: number, unit: string): string {
  return `${formatNumber(amount)} ${amount === 1 ? unit.replace(/s$/, "") : unit}`;
}

/** What happened, written to follow the guest's name. */
export function describeEntry({ operation, amount, adjustment_id, unit = "points" }: LedgerEntry): string {
  // A finished stamp card is stored as a negative adjustment; owners know it as a reward earned.
  if (amount < 0 && /^stamp-.+-reset$/.test(adjustment_id ?? "")) return "filled a card and earned a reward";
  const value = amountOf(Math.abs(amount), unit);
  if (operation === "accrual") return `earned ${value}`;
  if (operation === "redemption") return `spent ${value} on a reward`;
  if (operation === "expiration") return `had ${value} expire`;
  return amount < 0 ? `had ${value} taken back` : `was given ${value}`;
}
