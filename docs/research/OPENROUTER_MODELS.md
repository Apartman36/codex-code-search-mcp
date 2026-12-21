# OpenRouter Model Research

Checked against the live OpenRouter catalog and publisher documentation on 2026-08-18. Availability and routing can change at runtime; this file records the evidence used for the initial release. The harmless synthetic smoke returned HTTP 403, so no successful live response or model identity was validated in this environment.

## Embedding model

| Property | Finding |
| --- | --- |
| Configured ID | `nvidia/nemotron-3-embed-1b:free` |
| Canonical catalog slug | `nvidia/nemotron-3-embed-1b-20260716` |
| Release | 2026-07-16 |
| Price at research time | $0 input and output |
| Live providers | NVIDIA only |
| OpenRouter context advertisement | 32,768 tokens |
| Native vector dimension | 2,048 floats |
| Normalization | L2-normalized |
| Query prefix | `query: ` |
| Document prefix | `passage: ` |
| Publisher repository SHA | `9e0b24858b1195815ecb1188ffa1b73bcea7b30a` |

NVIDIA's OpenAI-compatible guidance explicitly requires callers to add the query/document prefixes. The provider fingerprint therefore includes both prefixes, normalization, and the validated 2,048 dimension. The implementation does not combine this vector space with MiniLM.

The publisher checkpoint advertises 32,768 tokens, while NVIDIA's optimized NIM support matrix currently validates 4,096. Code chunks stay well below 4,096 tokens and are never silently truncated.

Requests use the exact `:free` identifier and include provider routing that:

- restricts routing to NVIDIA;
- disables provider fallback;
- rejects configuration that requests paid fallback; and
- validates response index order, count, finite values, normalization, and the
  expected 2,048 dimensions.

The server never substitutes `openrouter/free`, strips `:free`, or supplies a
paid fallback model list. It does not send an unverified price-cap extension.
OpenRouter can change free endpoint eligibility or availability; that condition
fails closed.

## Remote privacy decision

The sole free NVIDIA endpoint explicitly warns that requests are logged/collected and should not contain confidential or personal data. Remote code embedding is therefore an explicit opt-in for non-sensitive repositories. Local MiniLM or lexical-only search is the default privacy-preserving path.

Strict `data_collection: deny` or zero-data-retention routing may leave no eligible free endpoint. That condition fails closed to a compatible local index or BM25; the server never silently relaxes privacy flags.

Secret scanning reduces accidental leakage but does not make proprietary source safe to upload. Remote embeddings transmit the selected prefixed code chunks to OpenRouter/NVIDIA infrastructure.

## API and failure policy

Embeddings use `POST /api/v1/embeddings` with batched string arrays. The client
batches up to 16 inputs by default but does not maintain a proactive daily quota
counter. At research time, OpenRouter documented 20 requests/minute and either
50 or 1,000 free-model requests/day depending on purchased-credit history;
failed free requests count toward quota.

At most three attempts are made for transient transport failures and 408, 429,
500, 502, 503, and 529 responses. `Retry-After` wins; otherwise the client uses
exponential backoff with full jitter. Authentication, payment, invalid request,
unknown model, pricing, dimension, and privacy-policy failures are terminal.
After the final failure, the search/index caller degrades without mixing vector
spaces; this release does not maintain a cross-request circuit breaker.

Diagnostics may include status, typed provider error, latency, and whether
credentials are configured. They never include credentials, source input, or
returned vectors.

### Development validation status

The manual embedding smoke sent only the hard-coded synthetic string and
returned HTTP 403 on 2026-08-18. Consequently, this environment has not
validated a successful live response, account eligibility, or the advertised
2,048-dimensional output. Research evidence and client validation remain in
place, but the remote acceptance gate is not claimed as passed.

## Reranker

| Property | Finding |
| --- | --- |
| Configured ID | `nvidia/llama-nemotron-rerank-vl-1b-v2:free` |
| Release on OpenRouter | 2026-06-09 |
| Price at research time | Free |
| Live providers | NVIDIA only |
| OpenRouter context advertisement | 10,240 tokens |
| Text-only input | Explicitly supported by the NVIDIA model card |
| Publisher repository SHA | `9c20c4aedf9ec87b6b7346c3bc4754ea030dab35` |

The `/api/v1/rerank` endpoint accepts a string query, string document array, and `top_n`. Text-only support is real, but the model was fine-tuned on image data and the published retrieval gains are not source-code results. `auto` therefore remains disabled until this project's executed code-search evaluation shows Recall/MRR improvement. `on` remains an explicit, privacy-sensitive override. Every failure falls back to ordinary RRF.

Remote reranking transmits the query and selected candidate chunks to OpenRouter/NVIDIA infrastructure and uses the same no-paid-fallback routing rules.

The reranker was not live-tested in this development environment. No quality,
latency, or account-availability claim is made, and `auto` remains effectively
off.

## Primary sources

- [OpenRouter embedding model](https://openrouter.ai/nvidia/nemotron-3-embed-1b%3Afree?view=api)
- [OpenRouter embedding catalog API](https://openrouter.ai/api/v1/embeddings/models)
- [OpenRouter embedding request reference](https://openrouter.ai/docs/api/reference/embeddings)
- [NVIDIA Nemotron Embed model card](https://huggingface.co/nvidia/Nemotron-3-Embed-1B-BF16/blob/main/README.md)
- [NVIDIA embedding API reference](https://docs.nvidia.com/nim/nemo-retriever/text-embedding/latest/reference.html)
- [NVIDIA embedding support matrix](https://docs.nvidia.com/nim/nemo-retriever/text-embedding/latest/support-matrix.html)
- [OpenRouter provider routing](https://openrouter.ai/docs/guides/routing/provider-selection)
- [OpenRouter errors](https://openrouter.ai/docs/api/reference/errors-and-debugging)
- [OpenRouter free-tier FAQ](https://openrouter.ai/docs/faq)
- [OpenRouter reranker model](https://openrouter.ai/nvidia/llama-nemotron-rerank-vl-1b-v2%3Afree/pricing)
- [OpenRouter rerank request reference](https://openrouter.ai/docs/api/api-reference/rerank/create-rerank)
- [NVIDIA reranker model card](https://huggingface.co/nvidia/llama-nemotron-rerank-vl-1b-v2)
