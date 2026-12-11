import { formatMoney, type Currency } from "@/lib/money";

/** A Study Credits amount, shown as money in its currency (kept apart from the drawer, which loads on demand). */
export function formatCredits(cents: number, currency?: Currency): string {
  return formatMoney(cents, currency);
}
