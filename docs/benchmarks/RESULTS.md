# Benchmark and Smoke Results

Evidence date: 2026-08-21. Platform: Windows NT build 26200, 64-bit Node
`v22.23.2`, eight logical processors visible to the command sandbox.

## Verified local-model smoke

| Check | Result |
| --- | --- |
| Model | `Xenova/all-MiniLM-L6-v2` |
| Revision | `751bff37182d3f1213fa05d7196b954e230abad9` |
| Artifact integrity | Four pinned SHA-256 digests passed |
| Total cached bytes | 23,685,047 bytes |
| Runtime mode | CPU, q8, local files only |
| Output | 384-dimensional normalized float32 vectors |
| Cold load + first synthetic inference | approximately 1,186.2 ms |
| Subsequent small synthetic inference | approximately 4.0 ms |

The inputs were harmless synthetic strings. The second inference used the
already loaded local pipeline. These are smoke measurements from one development
run, not statistically sampled benchmark percentiles.

## Remote-provider status

The OpenRouter embedding smoke used only synthetic public text and returned
HTTP 403. Therefore the live free Nemotron route, its 2,048-dimensional response,
and current account eligibility were **not validated** in this environment. No
successful remote embedding result is claimed.

The free reranker was not live-tested. `auto` remains effectively off, and no
code-search quality or latency improvement is claimed.

## Synthetic retrieval benchmark

`npm run benchmark` completed against the committed synthetic fixture. The
machine-readable evidence is [latest.json](latest.json), measured at
`2026-08-21T13:42:01.625Z` on a 13th-generation Intel Core i3-1315U with eight
logical processors, Windows `10.0.26200`, and Node `v22.23.2`.

The run indexed 21 files into 129 chunks in 4,275.8 ms and evaluated 14
non-history queries. One Git-history query was excluded because Git retrieval is
verified with a programmatically created repository rather than this static
fixture. The query dataset SHA-256 is
`25cd5b21fd58ae331ee16cb1587c33f21d1487dd0f984d0d7ac2544c7dfd8df2`; the
local embedding fingerprint ID is
`d3072291aba13c744faf0229e171f446f5d313341919439437d25775a508d929`.

| Retrieval mode | Recall@5 | Recall@10 | MRR | nDCG@10 | p50 latency | p95 latency |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Symbol only | 0.119 | 0.119 | 0.143 | 0.139 | 8.1 ms | 67.4 ms |
| BM25 only | 0.560 | 0.679 | 0.540 | 0.527 | 14.8 ms | 69.1 ms |
| Local MiniLM vector only | 0.411 | 0.542 | 0.476 | 0.425 | 17.6 ms | 124.3 ms |
| BM25 + local vector RRF | 0.565 | 0.685 | 0.650 | 0.549 | 100.6 ms | 156.2 ms |

Symbol-only scores use the full mixed query set, most of which are behavioral
rather than identifier queries; they are not a measure limited to the two
explicit symbol cases. Hybrid produced the strongest MRR in this run and a
small Recall improvement over BM25, while local vectors alone trailed BM25 on
this English-heavy code fixture.

Latency includes query embedding for vector and hybrid modes but excludes the
one-time index build. Each query contributes one latency observation per mode;
these are dataset-run percentiles, not a sustained-load benchmark. The run used
one observation per query with no warmup and is therefore evidence of bounded
fixture behavior, not an SLO. Do not extrapolate throughput without repeated
isolated runs.

MiniLM is English-centric. Russian cases remain in the evidence, but this run
does not establish multilingual quality parity. nDCG@10 uses the graded
relevance values committed in the query dataset.

See [METHODOLOGY.md](METHODOLOGY.md) for the procedure and the JSON file for
per-query ranked paths/symbols and unrounded values.

Future dated runs should use [RESULTS_TEMPLATE.md](RESULTS_TEMPLATE.md) so
environment, omissions, failures, and privacy evidence remain comparable.
