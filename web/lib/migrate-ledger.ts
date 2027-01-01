import { toLamports } from "./sol";

/**
 * Before the SDK, this site stored a send's amount as the SOL text the user
 * typed (`amount`). The SDK stores `lamports`. Rewrite old entries in place;
 * every other entry stays as it is, and nothing is ever dropped. Returns the
 * same text when there is nothing to do.
 */
export function migrateLedger(text: string): string {
  const ledger = JSON.parse(text) as Record<string, string>;
  let changed = false;
  for (const [vault, entry] of Object.entries(ledger)) {
    const { amount, ...rest } = JSON.parse(entry);
    if (rest.op !== "split" || amount === undefined) continue;
    ledger[vault] = JSON.stringify({ ...rest, lamports: toLamports(amount).toString() });
    changed = true;
  }
  return changed ? JSON.stringify(ledger) : text;
}
