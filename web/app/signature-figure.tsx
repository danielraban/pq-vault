const CHAINS = 36;
export const LINKS = 16;
const CELL = 12;
const STEP = 15;

/** One digit (0..15) per chain, summing to 297 like every real signature. */
export const digits = (() => {
  const d: number[] = [];
  let x = 7;
  for (let i = 0; i < CHAINS; i++) {
    x = (x * 1103515245 + 12345) % 2147483648;
    d.push((x >>> 20) % 16); // high bits: an LCG's low bits cycle
  }
  let sum = d.reduce((a, b) => a + b, 0);
  for (let i = 0; sum !== 297; i = (i + 1) % CHAINS) {
    if (sum < 297 && d[i] < 15) {
      d[i]++;
      sum++;
    } else if (sum > 297 && d[i] > 0) {
      d[i]--;
      sum--;
    }
  }
  return d;
})();

/** What link `k` of a chain is, when the signature reveals link `digit`. */
export const role = (k: number, digit: number) =>
  k === digit ? "revealed" : k < digit ? "secret" : k === LINKS - 1 ? "public" : "hashed";

const legend = [
  ["secret", "Secret"],
  ["revealed", "In the signature"],
  ["hashed", "Hashed by the verifier"],
  ["public", "Chain end"],
] as const;

/** The shape of one Winternitz signature: 36 hash chains, hashed upward. */
export function SignatureFigure() {
  return (
    <figure className="sig">
      <svg viewBox={`0 0 ${CHAINS * STEP - (STEP - CELL)} ${LINKS * STEP - (STEP - CELL)}`} role="img" aria-label="Diagram of 36 hash chains with 16 links each">
        {digits.map((digit, i) =>
          Array.from({ length: LINKS }, (_, k) => (
            <rect key={`${i}-${k}`} x={i * STEP} y={(LINKS - 1 - k) * STEP} width={CELL} height={CELL} rx="1.5" className={role(k, digit)} />
          )),
        )}
      </svg>
      <figcaption>
        <ul className="legend">
          {legend.map(([name, label]) => (
            <li key={name}>
              <svg width="10" height="10" aria-hidden="true">
                <rect width="10" height="10" rx="1.5" className={name} />
              </svg>
              {label}
            </li>
          ))}
        </ul>
        One signature across 36 hash chains. The verifier hashes each revealed link up to the end of its chain and checks the ends
        against the vault&apos;s key. Going down a chain would mean inverting Keccak-256.
      </figcaption>
    </figure>
  );
}
