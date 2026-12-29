/* tslint:disable */
/* eslint-disable */

export class Bruter {
    free(): void;
    [Symbol.dispose](): void;
    constructor(bits: number, secret: Uint8Array | number[], start: number);
    /**
     * Try `budget` preimages. Returns the counter if found, else -1.
     */
    step(budget: number): number;
    tried(): number;
}

/**
 * A forgery session the worker drives in batches.
 */
export class Forger {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * `signatures` and `digests` are flat concatenations (849 and 32 bytes each).
     */
    constructor(verifying_key: Uint8Array | number[], signatures: Uint8Array | number[], digests: Uint8Array | number[], target: Uint8Array | number[], salt_base: number);
    /**
     * Try `budget` salts. Returns the 849-byte signature if found, else empty.
     */
    step(budget: number): Uint8Array;
    tried(): number;
}

/**
 * Pack a victim as vk(41) ‖ target(32) ‖ [digest(32) ‖ sig(849)]×reuses.
 */
export function gen_victim(reuses: number): Uint8Array;

/**
 * The genuine verifier, for the page to confirm a forgery is real.
 */
export function verify(verifying_key: Uint8Array | number[], digest: Uint8Array | number[], signature: Uint8Array | number[]): boolean;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_bruter_free: (a: number, b: number) => void;
    readonly __wbg_forger_free: (a: number, b: number) => void;
    readonly bruter_new: (a: number, b: number, c: number, d: number) => number;
    readonly bruter_step: (a: number, b: number) => number;
    readonly bruter_tried: (a: number) => number;
    readonly forger_new: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => [number, number, number];
    readonly forger_step: (a: number, b: number) => [number, number];
    readonly forger_tried: (a: number) => number;
    readonly gen_victim: (a: number) => [number, number];
    readonly verify: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number];
    readonly __wbindgen_exn_store: (a: number) => void;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __externref_table_dealloc: (a: number) => void;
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
