# blood-zstd-wasm

A standalone, zero-dependency Zstd compression and decompression WebAssembly codec written in [Blood](https://blood-lang.org/), compiling to a freestanding **176 KB raw (~65 KiB gzipped)** `wasm32-unknown-unknown` module with SIMD128 enabled and **zero host imports**.

> **Experimental:** [Blood](https://github.com/anomalyco/blood) is early pre-alpha (`v0.0.25`). Expect rough edges and breaking changes.

## Features

- **Zero host imports:** Runs identically in browsers, Cloudflare Workers (synchronous `fromModule`), Node.js, and Bun without WASI shims or glue code.
- **Full Zstd codec:** Standard decompression, compression, frame-header `contentSize` probing, unknown-size streaming frames (exponential growth), and trained/raw-content dictionary decompression (`decompressWithDict`).
- **Low-churn buffer reuse:** Reuses linear-memory scratch buffers across calls (`BloodZstdRuntime`), avoiding per-page `alloc`/`free` overhead when decoding Parquet or columnar pages.
- **Drop-in `hyparquet` adapter:** `runtime.hyparquetCompressors()` returns `{ ZSTD }` ready for `parquetRead(...)`.

## WASM ABI (`src/lib.blood`)

- `bz_version() -> u32`
- `bz_content_size(input: [u8]) -> i64` (`>= 0` bytes, `-1` unknown, `-2` invalid / >128 MiB)
- `bz_decompress_into(input: [u8], mut out: [u8]) -> i32` (`>= 0` bytes written, `-1` invalid, `-2` buffer too small)
- `bz_decompress_with_dict_into(input: [u8], raw_dict: [u8], mut out: [u8]) -> i32`
- `bz_compress_into(input: [u8], mut out: [u8]) -> i32`

## Usage

### Browser / Node / Bun

```ts
import { BloodZstdRuntime } from "blood-zstd-wasm";
import wasmUrl from "blood-zstd-wasm/wasm?url";

const wasmBytes = await fetch(wasmUrl).then((r) => r.arrayBuffer());
const zstd = await BloodZstdRuntime.instantiate(wasmBytes);

const compressed = zstd.compress(new TextEncoder().encode("hello zstd"));
const plain = zstd.decompress(compressed);
```

### Cloudflare Workers + `hyparquet`

```ts
import wasmModule from "blood-zstd-wasm/wasm";
import { BloodZstdRuntime } from "blood-zstd-wasm";
import { parquetRead } from "hyparquet";

const zstd = BloodZstdRuntime.fromModule(wasmModule);

await parquetRead({
  file,
  compressors: zstd.hyparquetCompressors(),
  onComplete(rows) { /* ... */ },
});
```

## Building & Testing

Requires [Blood](https://blood-lang.org/) (`v0.0.25+`), plus `clang` and `wasm-ld` (`brew install llvm lld` on macOS) for WebAssembly builds:

```sh
# Type-check, lint, and run Blood unit + property tests
blood load .
blood check
blood lint
blood test

# Build dist/blood-zstd.wasm + TypeScript declarations and run Node tests
npm install
npm test
```

## License

Apache-2.0
