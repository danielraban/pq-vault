#!/bin/sh
# Install the packed tarball in an empty project, type-check against it and
# load the signer, so that a broken `exports` or a missing file fails here.
set -eu
cd "$(dirname "$0")/.."
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
npm pack --silent --pack-destination "$dir" > /dev/null
cd "$dir"
echo '{"private":true,"type":"module"}' > package.json
npm install --silent --no-audit --no-fund ./*.tgz @solana/kit@8.7.0 typescript@5.9.3 @types/node@24.19.5
cat > index.ts <<'EOF'
import { createVaultClient, loadSigner, parseBackup, seedToWords, type VaultClient } from "@pq-vault/sdk";
import { fileLedger } from "@pq-vault/sdk/node";
import { vaultAddress } from "@pq-vault/sdk/unsafe";

await loadSigner();
const seed = parseBackup(seedToWords(new Uint8Array(32).fill(1)));
const client: VaultClient = await createVaultClient({ seed, ledger: fileLedger("ledger") });
if (client.address(0) !== vaultAddress(seed, 0)) throw new Error("address mismatch");
// @ts-expect-error a ledger is required
await createVaultClient({ seed }).then(() => { throw new Error("no ledger was accepted"); }, () => {});
console.log("package ok:", client.address(0));
EOF
npx tsc --strict --module nodenext --target es2022 --skipLibCheck --types node index.ts
node index.js
