/**
 * Zero-dependency TypeScript runtime for `blood-zstd-wasm` — a freestanding
 * `wasm32-unknown-unknown` (SIMD128, zero host imports) Zstd codec written in Blood.
 *
 * Reuses linear-memory scratch buffers across calls to avoid per-page
 * `blood_alloc`/`blood_free` churn, refreshing TypedArray views whenever
 * WebAssembly memory grows.
 */

export type BloodZstdExports = {
  memory: WebAssembly.Memory;
  __wasm_call_ctors?: () => void;
  blood_alloc: (len: number, align: number) => number;
  blood_free: (ptr: number, len: number) => void;
  bz_version: () => number;
  bz_content_size: (inPtr: number, inLen: number) => bigint;
  bz_decompress_into: (inPtr: number, inLen: number, outPtr: number, outCap: number) => number;
  bz_decompress_with_dict_into: (
    inPtr: number,
    inLen: number,
    dictPtr: number,
    dictLen: number,
    outPtr: number,
    outCap: number,
  ) => number;
  bz_compress_into: (inPtr: number, inLen: number, outPtr: number, outCap: number) => number;
};

const ERR_TOO_LARGE = -2;
const CONTENT_SIZE_UNKNOWN = -1n;
const CONTENT_SIZE_INVALID = -2n;
const MAX_BUFFER_BYTES = 128 * 1024 * 1024;
const INITIAL_UNKNOWN_OUTPUT_CAP = 64 * 1024;

export class BloodZstdRuntime {
  readonly #exports: BloodZstdExports;
  #inPtr = 0;
  #inCap = 0;
  #dictPtr = 0;
  #dictCap = 0;
  #outPtr = 0;
  #outCap = 0;

  private constructor(exports: BloodZstdExports) {
    this.#exports = exports;
    this.#exports.__wasm_call_ctors?.();
  }

  /** Synchronously instantiate from a compiled `WebAssembly.Module` (ideal for Cloudflare Workers). */
  static fromModule(mod: WebAssembly.Module): BloodZstdRuntime {
    const instance = new WebAssembly.Instance(mod);
    return new BloodZstdRuntime(instance.exports as unknown as BloodZstdExports);
  }

  /** Asynchronously instantiate from raw WASM bytes or a `WebAssembly.Module`. */
  static async instantiate(source: BufferSource | WebAssembly.Module): Promise<BloodZstdRuntime> {
    if (source instanceof WebAssembly.Module) {
      return BloodZstdRuntime.fromModule(source);
    }
    const { instance } = await WebAssembly.instantiate(source, {});
    return new BloodZstdRuntime(instance.exports as unknown as BloodZstdExports);
  }

  version(): number {
    return this.#exports.bz_version() >>> 0;
  }

  /** Returns the declared uncompressed size from the Zstd frame header, or `null` when unknown. */
  contentSize(input: Uint8Array): number | null {
    const inLen = input.byteLength;
    const inPtr = this.#ensureIn(inLen);
    if (inLen > 0) {
      new Uint8Array(this.#exports.memory.buffer, inPtr, inLen).set(input);
    }
    const declared = this.#exports.bz_content_size(inPtr, inLen);
    if (declared === CONTENT_SIZE_INVALID) {
      throw new Error("Invalid Zstd frame header");
    }
    return declared === CONTENT_SIZE_UNKNOWN ? null : Number(declared);
  }

  /** Decompresses a Zstd frame. Passing `outputLength` skips header probing when exact size is known (e.g. Parquet pages). */
  decompress(input: Uint8Array, outputLength?: number): Uint8Array {
    const inLen = input.byteLength;
    const inPtr = this.#ensureIn(inLen);
    if (inLen > 0) {
      new Uint8Array(this.#exports.memory.buffer, inPtr, inLen).set(input);
    }

    let { targetCap, capIsExact } = this.#resolveOutputCap(inPtr, inLen, outputLength);
    for (;;) {
      const outPtr = this.#ensureOut(targetCap);
      const written = this.#exports.bz_decompress_into(inPtr, inLen, outPtr, targetCap);
      if (written >= 0) {
        const result = new Uint8Array(written);
        if (written > 0) {
          result.set(new Uint8Array(this.#exports.memory.buffer, outPtr, written));
        }
        return result;
      }
      if (written === ERR_TOO_LARGE && !capIsExact && targetCap < MAX_BUFFER_BYTES) {
        targetCap = Math.min(MAX_BUFFER_BYTES, Math.max(targetCap * 2, 4096));
        continue;
      }
      throw new Error(
        written === ERR_TOO_LARGE
          ? `Zstd decompressed size exceeded buffer (${targetCap} bytes)`
          : "Invalid Zstd compressed data",
      );
    }
  }

  /** Decompresses a Zstd frame using a formatted or raw-content Zstd dictionary. */
  decompressWithDict(input: Uint8Array, dict: Uint8Array, outputLength?: number): Uint8Array {
    const inLen = input.byteLength;
    const inPtr = this.#ensureIn(inLen);
    if (inLen > 0) {
      new Uint8Array(this.#exports.memory.buffer, inPtr, inLen).set(input);
    }
    const dictLen = dict.byteLength;
    const dictPtr = this.#ensureDict(dictLen);
    if (dictLen > 0) {
      new Uint8Array(this.#exports.memory.buffer, dictPtr, dictLen).set(dict);
    }

    let { targetCap, capIsExact } = this.#resolveOutputCap(inPtr, inLen, outputLength);
    for (;;) {
      const outPtr = this.#ensureOut(targetCap);
      const written = this.#exports.bz_decompress_with_dict_into(
        inPtr,
        inLen,
        dictPtr,
        dictLen,
        outPtr,
        targetCap,
      );
      if (written >= 0) {
        const result = new Uint8Array(written);
        if (written > 0) {
          result.set(new Uint8Array(this.#exports.memory.buffer, outPtr, written));
        }
        return result;
      }
      if (written === ERR_TOO_LARGE && !capIsExact && targetCap < MAX_BUFFER_BYTES) {
        targetCap = Math.min(MAX_BUFFER_BYTES, Math.max(targetCap * 2, 4096));
        continue;
      }
      throw new Error(
        written === ERR_TOO_LARGE
          ? `Zstd decompressed size exceeded buffer (${targetCap} bytes)`
          : "Invalid Zstd compressed data or dictionary",
      );
    }
  }

  /** Compresses bytes into a standard Zstd frame. */
  compress(input: Uint8Array): Uint8Array {
    const inLen = input.byteLength;
    if (inLen > MAX_BUFFER_BYTES) {
      throw new Error(`Zstd input exceeds limit (${inLen} bytes)`);
    }
    const inPtr = this.#ensureIn(inLen);
    if (inLen > 0) {
      new Uint8Array(this.#exports.memory.buffer, inPtr, inLen).set(input);
    }

    let targetCap = Math.min(MAX_BUFFER_BYTES, Math.max(inLen + (inLen >> 3) + 128, 256));
    for (;;) {
      const outPtr = this.#ensureOut(targetCap);
      const written = this.#exports.bz_compress_into(inPtr, inLen, outPtr, targetCap);
      if (written >= 0) {
        const result = new Uint8Array(written);
        if (written > 0) {
          result.set(new Uint8Array(this.#exports.memory.buffer, outPtr, written));
        }
        return result;
      }
      if (written === ERR_TOO_LARGE && targetCap < MAX_BUFFER_BYTES) {
        targetCap = Math.min(MAX_BUFFER_BYTES, targetCap * 2);
        continue;
      }
      throw new Error(`Zstd compression failed (code ${written})`);
    }
  }

  /** Drop-in `compressors` map for `hyparquet` (`parquetRead({ compressors: runtime.hyparquetCompressors() })`). */
  hyparquetCompressors(): { ZSTD: (input: Uint8Array, outputLength?: number) => Uint8Array } {
    return {
      ZSTD: (input: Uint8Array, outputLength?: number) => this.decompress(input, outputLength),
    };
  }

  #safeFree(ptr: number, len: number): void {
    try {
      this.#exports.blood_free(ptr, len);
    } catch {
      // Blood 0.0.27+ retires a wasm32 instance after a trap.
    }
  }

  /** Releases reusable WASM scratch buffers. */
  dispose(): void {
    if (this.#inPtr !== 0) {
      this.#safeFree(this.#inPtr, this.#inCap);
      this.#inPtr = 0;
      this.#inCap = 0;
    }
    if (this.#dictPtr !== 0) {
      this.#safeFree(this.#dictPtr, this.#dictCap);
      this.#dictPtr = 0;
      this.#dictCap = 0;
    }
    if (this.#outPtr !== 0) {
      this.#safeFree(this.#outPtr, this.#outCap);
      this.#outPtr = 0;
      this.#outCap = 0;
    }
  }

  #resolveOutputCap(
    inPtr: number,
    inLen: number,
    outputLength?: number,
  ): { targetCap: number; capIsExact: boolean } {
    if (outputLength !== undefined && outputLength >= 0) {
      if (outputLength > MAX_BUFFER_BYTES) {
        throw new Error(`Zstd output length exceeds limit (${outputLength} bytes)`);
      }
      return { targetCap: outputLength, capIsExact: true };
    }
    const declared = this.#exports.bz_content_size(inPtr, inLen);
    if (declared === CONTENT_SIZE_INVALID) {
      throw new Error("Invalid Zstd frame header");
    }
    if (declared !== CONTENT_SIZE_UNKNOWN) {
      return { targetCap: Number(declared), capIsExact: true };
    }
    return {
      targetCap: Math.min(MAX_BUFFER_BYTES, Math.max(inLen * 4, INITIAL_UNKNOWN_OUTPUT_CAP)),
      capIsExact: false,
    };
  }

  #ensureIn(len: number): number {
    if (len === 0) return 0;
    if (len <= this.#inCap) return this.#inPtr;
    if (this.#inPtr !== 0) {
      this.#exports.blood_free(this.#inPtr, this.#inCap);
      this.#inPtr = 0;
      this.#inCap = 0;
    }
    const nextCap = Math.max(len, this.#inCap * 2, 4096);
    const ptr = this.#exports.blood_alloc(nextCap, 16) >>> 0;
    if (ptr === 0) throw new Error(`blood_alloc failed for input buffer (${nextCap} bytes)`);
    this.#inPtr = ptr;
    this.#inCap = nextCap;
    return ptr;
  }

  #ensureDict(len: number): number {
    if (len === 0) return 0;
    if (len <= this.#dictCap) return this.#dictPtr;
    if (this.#dictPtr !== 0) {
      this.#exports.blood_free(this.#dictPtr, this.#dictCap);
      this.#dictPtr = 0;
      this.#dictCap = 0;
    }
    const nextCap = Math.max(len, this.#dictCap * 2, 4096);
    const ptr = this.#exports.blood_alloc(nextCap, 16) >>> 0;
    if (ptr === 0) throw new Error(`blood_alloc failed for dictionary buffer (${nextCap} bytes)`);
    this.#dictPtr = ptr;
    this.#dictCap = nextCap;
    return ptr;
  }

  #ensureOut(len: number): number {
    if (len === 0) return 0;
    if (len <= this.#outCap) return this.#outPtr;
    if (this.#outPtr !== 0) {
      this.#exports.blood_free(this.#outPtr, this.#outCap);
      this.#outPtr = 0;
      this.#outCap = 0;
    }
    const nextCap = Math.max(len, this.#outCap * 2, 4096);
    const ptr = this.#exports.blood_alloc(nextCap, 16) >>> 0;
    if (ptr === 0) throw new Error(`blood_alloc failed for output buffer (${nextCap} bytes)`);
    this.#outPtr = ptr;
    this.#outCap = nextCap;
    return ptr;
  }
}
