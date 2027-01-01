import { address, type Address } from "@solana/kit";
import { SolanaSignTransaction, type SolanaSignTransactionFeature } from "@solana/wallet-standard-features";
import type { Wallet, WalletAccount } from "@wallet-standard/base";

/** Pays network fees, rent and deposits. It never controls vault funds. */
export interface Payer {
  address: Address;
  /** Sign a serialized transaction as its fee payer and return it serialized. */
  signTransaction(transaction: Uint8Array, chain: `solana:${string}`): Promise<Uint8Array>;
}

/** A connected Wallet Standard wallet (Phantom, Solflare, Backpack) as payer. */
export function walletPayer(wallet: Wallet, account: WalletAccount): Payer {
  const feature = (wallet.features as Partial<SolanaSignTransactionFeature>)[SolanaSignTransaction];
  if (!feature) throw new Error(`${wallet.name} cannot sign Solana transactions`);
  return {
    address: address(account.address),
    async signTransaction(transaction, chain) {
      const [{ signedTransaction }] = await feature.signTransaction({ account, transaction, chain });
      return signedTransaction;
    },
  };
}
