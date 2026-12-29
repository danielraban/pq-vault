import { VaultApp } from "./vault";

export default function Home() {
  return (
    <>
      <section className="hero">
        <h1>SOL that a quantum computer cannot take.</h1>
        <p>
          Each vault is locked by a hash-based Winternitz one-time signature instead of an Ed25519 key. Shor&apos;s algorithm breaks
          Ed25519; it does not break Keccak-256. Verification runs on-chain in about 35,000 compute units, for the normal 0.000005 SOL
          fee. <a href="/writeup">How it works</a>.
        </p>
        <p className="warn">Devnet only. Unaudited. Do not deposit real funds.</p>
      </section>
      <VaultApp />
    </>
  );
}
