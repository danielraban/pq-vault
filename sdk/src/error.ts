export type VaultErrorCode =
  /** The key already committed to, or signed, a different request. Never work around this. */
  | "KEY_COMMITTED"
  /** Chain history could not be read, so signing would be unsafe. */
  | "HISTORY_UNREADABLE"
  | "VAULT_NOT_OPEN"
  /** Often means an earlier try did land. */
  | "VAULT_SPENT"
  /** Often means an earlier `open` of this index did land. */
  | "VAULT_ALREADY_OPEN"
  | "CHANGE_VAULT_SPENT"
  /** Another vault's pending send needs this index. Retry that send first. */
  | "CHANGE_VAULT_RESERVED"
  /** Another process opened the chosen change vault first. Nothing was signed; send again. */
  | "CHANGE_VAULT_TAKEN"
  | "INVALID_INDEX"
  | "INVALID_AMOUNT"
  | "INSUFFICIENT_FUNDS"
  | "INVALID_RECIPIENT"
  | "RECIPIENT_IS_PROGRAM"
  | "BELOW_RENT_MINIMUM"
  | "NOTHING_PENDING"
  | "NO_FRESH_KEY"
  /** It landed and failed. Only the same request can be sent again. */
  | "TRANSACTION_FAILED"
  /** It may still land. Only the same request can be sent again. */
  | "NOT_CONFIRMED";

export class VaultError extends Error {
  override name = "VaultError";
  constructor(
    readonly code: VaultErrorCode,
    message: string,
  ) {
    super(message);
  }
}
