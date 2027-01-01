/* tslint:disable */
/* eslint-disable */

export function close_data(seed: Uint8Array | number[], index: number, program: Uint8Array | number[], recipient: Uint8Array | number[]): Uint8Array;

export function open_data(seed: Uint8Array | number[], index: number, program: Uint8Array | number[]): Uint8Array;

export function parse_backup(text: string): Uint8Array;

/**
 * Digest of a split/close request, to compare with chain history.
 */
export function request_digest(program: Uint8Array | number[], vault: Uint8Array | number[], close: boolean, amount: bigint, recipient: Uint8Array | number[], refund: Uint8Array | number[]): Uint8Array;

export function seed_to_words(seed: Uint8Array | number[]): string;

/**
 * The digest key `index` really signed in a past instruction (32
 * bytes), or empty if it is not a verified spend of that vault.
 * `accounts` is the instruction's account keys, 32 bytes each.
 */
export function signed_digest(seed: Uint8Array | number[], index: number, program: Uint8Array | number[], data: Uint8Array | number[], accounts: Uint8Array | number[]): Uint8Array;

export function split_data(seed: Uint8Array | number[], index: number, program: Uint8Array | number[], amount: bigint, recipient: Uint8Array | number[], refund: Uint8Array | number[]): Uint8Array;

/**
 * Returns `key(41) ‖ vault(32) ‖ bump(1)`.
 */
export function vault_for(seed: Uint8Array | number[], index: number, program: Uint8Array | number[]): Uint8Array;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly close_data: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly open_data: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly parse_backup: (a: number, b: number) => [number, number, number, number];
    readonly request_digest: (a: number, b: number, c: number, d: number, e: number, f: bigint, g: number, h: number, i: number, j: number) => [number, number, number, number];
    readonly seed_to_words: (a: number, b: number) => [number, number, number, number];
    readonly signed_digest: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => [number, number, number, number];
    readonly split_data: (a: number, b: number, c: number, d: number, e: number, f: bigint, g: number, h: number, i: number, j: number) => [number, number, number, number];
    readonly vault_for: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
