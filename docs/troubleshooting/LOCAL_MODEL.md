# Local MiniLM Troubleshooting

The local provider uses `Xenova/all-MiniLM-L6-v2` at revision
`751bff37182d3f1213fa05d7196b954e230abad9`, q8 ONNX inference on CPU, mean
pooling, L2 normalization, and 384-dimensional float32 output.

## Cache location

The default model root on Windows is:

```text
%LOCALAPPDATA%\codex-code-search-mcp\models\Xenova\all-MiniLM-L6-v2\
```

Override the root with `CODE_SEARCH_MODEL_CACHE_DIR`. The verified bundle has
four files totaling 23,685,047 bytes (22.59 MiB):

| Artifact | Bytes | SHA-256 |
| --- | ---: | --- |
| `config.json` | 650 | `7135149f7cffa1a573466c6e4d8423ed73b62fd2332c575bf738a0d033f70df7` |
| `tokenizer.json` | 711,661 | `da0e79933b9ed51798a3ae27893d3c5fa4a201126cef75586296df9b4d2c62a0` |
| `tokenizer_config.json` | 366 | `9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3` |
| `onnx/model_quantized.onnx` | 22,972,370 | `afdb6f1a0e45b715d0bb9b11772f032c399babd23bfc31fed1c170afc848bdb1` |

## Download and verify

```powershell
npm run model:download
npm run model:verify
```

The downloader writes temporary `.part` files, verifies byte count and SHA-256,
and atomically publishes each read-only artifact. Re-running it reuses only a
fully verified cache. It logs filenames and integrity status, never vectors or
source inputs.

To discard and redownload the pinned bundle without manually deleting the
cache:

```powershell
npm run model:download -- --force
npm run model:verify
```

Do not use `--force` while another server process is loading the same cache.

## Offline verification

After one successful download, disconnect the network or block network access
for Node, then run:

```powershell
npm run model:verify
```

The provider sets local-only model loading and disables remote model fetches.
The command verifies all digests, loads the q8 model on CPU, and embeds two
synthetic strings. A successful run reports dimension, artifact count, total
bytes, and cold/warm latency on stderr.

The verified development smoke on Windows/Node 22 produced 384-dimensional
vectors from the complete 23,685,047-byte cache. Cold load plus first inference
was approximately 1,186.2 ms; a subsequent small inference was approximately
4.0 ms. These are single-run development measurements, not a hardware promise.

## Common failures

`Local MiniLM bundle is unavailable or corrupt`

: Run `npm run model:download`. If it persists, check free disk space, the
  configured cache root, antivirus quarantine, and whether a partial download
  is locked by another process. Do not bypass digest verification.

`Integrity check failed`

: A download was truncated or did not match the pinned revision. Retry on a
  stable connection. A proxy that rewrites downloads is incompatible with the
  pinned hashes.

ONNX Runtime DLL/load errors

: Confirm 64-bit Node 22.12 or newer, reinstall from the committed lockfile
  with `npm ci`, and ensure endpoint security did not quarantine the pinned
  `onnxruntime-node` native binary. The project does not require CUDA, DirectML,
  Python, WSL, or a C++ compiler.

Very slow first query

: Cold startup includes digest verification, ONNX session creation, and model
  loading. Keep the MCP server alive to reuse the in-process pipeline. Warm
  latency still depends on CPU, batch size, text length, thermal limits, and
  concurrent work.

Out of memory or sustained high CPU

: Reduce indexing concurrency/repository scope, exclude generated files, and
  avoid running multiple local indexers. The model is small, but parsing,
  LanceDB, and batched inference also consume memory.

## Quantization and index compatibility

This release intentionally supports only the pinned q8 artifact. Changing
quantization means changing the verified artifact manifest and the embedding
fingerprint; it is a source change and release decision, not an environment
toggle. A model, revision, dtype, pooling, normalization, prefix, dimension, or
chunker change requires a separate vector index or full reindex. Existing
vectors must never be relabeled or mixed.
