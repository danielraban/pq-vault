/**
 * Raw builders for custom transactions. Nothing here stops a key from signing
 * twice, and two different signatures from one key let ANYONE spend that
 * vault. `splitIx` and `closeIx` sign as soon as you call them.
 *
 * Before calling either one you must, in this order:
 * 1. check that the program will accept the request;
 * 2. check that `signedOnChain` returns no digest other than this request's
 *    `requestDigest`;
 * 3. durably record the request with `Ledger.putIfAbsent`, and stop if the
 *    record it returns is a different request.
 *
 * Use `createVaultClient` unless you cannot. Call `loadSigner()` first.
 */
export { closeIx, createRpc, openIx, requestDigest, signedOnChain, splitIx, vaultAddress } from "./chain.js";
export { loadSigner } from "./signer.js";
