/**
 * Hero art: the real shape of a Winternitz key. 36 hash chains of 16 links
 * each. On every chain one link glows: the position a signature reveals
 * (digits chosen so they sum to 297, the scheme's target sum). Pulses run up
 * a few chains the way a verifier hashes toward the public key. Static SVG
 * rendered on the server: no JS, no image request. CSS animates the pulses
 * and stops them under prefers-reduced-motion.
 */
const CHAINS = 36;
const LINKS = 16;
const W = 720;
const H = 520;
const dx = W / (CHAINS + 1);
const dy = (H - 80) / (LINKS - 1);

// Deterministic digits (0..15) summing to 297, like a real signature.
const digits = (() => {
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

const y = (k: number) => H - 40 - k * dy;

export function HeroChains() {
  return (
    <svg className="hero-chains" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="xMidYMid slice" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id="hc-line" gradientUnits="userSpaceOnUse" x1="0" y1={H} x2="0" y2="0">
          <stop offset="0" stopColor="#8b5cff" stopOpacity="0.15" />
          <stop offset="0.6" stopColor="#8b5cff" stopOpacity="0.55" />
          <stop offset="1" stopColor="#3ef0ff" stopOpacity="0.85" />
        </linearGradient>
        <radialGradient id="hc-glow">
          <stop offset="0" stopColor="#3ef0ff" stopOpacity="0.9" />
          <stop offset="1" stopColor="#3ef0ff" stopOpacity="0" />
        </radialGradient>
      </defs>
      {digits.map((d, i) => {
        const x = dx * (i + 1);
        return (
          <g key={i} className="chain">
            <line x1={x} x2={x} y1={y(0)} y2={y(LINKS - 1)} stroke="url(#hc-line)" strokeWidth="1.4" />
            {Array.from({ length: LINKS }, (_, k) => (
              <circle key={k} cx={x} cy={y(k)} r={k === d ? 3.2 : 1.6} className={k === d ? "node lit" : k === LINKS - 1 ? "node end" : "node"} />
            ))}
            <circle cx={x} cy={y(d)} r="11" fill="url(#hc-glow)" className="halo" />
            {i % 5 === 2 && <circle cx={x} cy={y(0)} r="2.4" className="pulse" style={{ animationDelay: `${(i * 0.37) % 4}s` }} />}
          </g>
        );
      })}
    </svg>
  );
}
