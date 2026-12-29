import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { BloodZstdRuntime } from "../dist/blood-zstd.js";

const WASM_BYTES = readFileSync(new URL("../dist/blood-zstd.wasm", import.meta.url));

describe("blood-zstd-wasm", () => {
  it("instantiates freestanding WASM with zero host imports and round-trips compress/decompress", async () => {
    const rt = await BloodZstdRuntime.instantiate(WASM_BYTES);
    try {
      assert.equal(rt.version(), 1);

      // Empty payload
      const emptyComp = rt.compress(new Uint8Array(0));
      assert.equal(rt.contentSize(emptyComp), 0);
      assert.deepEqual(rt.decompress(emptyComp), new Uint8Array(0));

      // Repetitive columnar-like payload (128 KiB)
      const payload = new Uint8Array(128 * 1024);
      for (let i = 0; i < payload.length; i++) {
        payload[i] = (i * 7 + (i >> 4)) % 251;
      }
      const comp = rt.compress(payload);
      assert.ok(comp.byteLength < payload.byteLength / 4, `expected strong compression, got ${comp.byteLength}`);
      assert.equal(rt.contentSize(comp), payload.byteLength);

      // Decompress with auto-detected size and with explicit outputLength (Parquet page fast path)
      assert.deepEqual(rt.decompress(comp), payload);
      assert.deepEqual(rt.decompress(comp, payload.byteLength), payload);

      // hyparquet compressor adapter
      const hy = rt.hyparquetCompressors();
      assert.deepEqual(hy.ZSTD(comp, payload.byteLength), payload);

      // Dictionary decompress path
      const dict = new TextEncoder().encode("prefix-shared-dictionary-bytes-");
      assert.deepEqual(rt.decompressWithDict(comp, dict, payload.byteLength), payload);

      // Error handling
      assert.throws(() => rt.contentSize(new Uint8Array([1, 2, 3, 4])), /Invalid Zstd frame header/);
      assert.throws(() => rt.decompress(new Uint8Array([1, 2, 3, 4])), /Invalid Zstd/);
      assert.throws(() => rt.decompress(comp, 16), /exceeded buffer/);
    } finally {
      rt.dispose();
    }
  });
});
