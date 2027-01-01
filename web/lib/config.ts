// Which cluster and program this build of the site talks to.
import { DEVNET } from "@pq-vault/sdk";
import { address } from "@solana/kit";

/** Each cluster's public RPC, wallet chain id and explorer suffix. A custom
 * NEXT_PUBLIC_RPC must also be added to connect-src in vercel.json. */
const CLUSTERS = {
  devnet: { rpcUrl: DEVNET.rpcUrl, chain: DEVNET.chain, explorer: "?cluster=devnet" },
  mainnet: { rpcUrl: "https://api.mainnet-beta.solana.com", chain: "solana:mainnet", explorer: "" },
} as const;
const clusterName = process.env.NEXT_PUBLIC_CLUSTER ?? "devnet";
if (!(clusterName in CLUSTERS)) throw new Error(`NEXT_PUBLIC_CLUSTER must be devnet or mainnet, got ${clusterName}`);
export const CLUSTER = clusterName as keyof typeof CLUSTERS;
const cluster = CLUSTERS[CLUSTER];

export const NETWORK = {
  rpcUrl: process.env.NEXT_PUBLIC_RPC ?? cluster.rpcUrl,
  chain: cluster.chain,
  programId: address(process.env.NEXT_PUBLIC_PROGRAM ?? DEVNET.programId),
};

/** One ledger per program: keys differ per program, and so do commitments. */
export const LEDGER_KEY = `pq-vault/ledger/${NETWORK.programId}`;

export const explorer = (sig: string) => `https://explorer.solana.com/tx/${sig}${cluster.explorer}`;
