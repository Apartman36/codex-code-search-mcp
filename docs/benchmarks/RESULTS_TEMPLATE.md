# Benchmark Results Template

Copy this structure to a dated result file. Replace every angle-bracket field;
never overwrite or hand-edit the machine-generated `latest.json` evidence.

## Run identity

| Field | Value |
| --- | --- |
| Measured at | `<ISO-8601 UTC>` |
| Commit | `<full SHA and clean/dirty>` |
| Command | `npm run benchmark` |
| OS / architecture | `<value>` |
| CPU / logical processors | `<value>` |
| Node / npm | `<value>` |
| Provider fingerprint | `<64-hex ID plus readable object>` |
| Model cache | `<cold/warm and verified bytes>` |
| Fixture/query hash | `<value>` |

## Corpus and indexing

| Files | Chunks | Evaluated queries | Excluded queries | Full indexing time |
| ---: | ---: | ---: | ---: | ---: |
| `<n>` | `<n>` | `<n>` | `<n>` | `<ms>` |

Record scanner/chunker throughput, no-change update, one-file update, and any
failure separately when those phases are measured. Do not infer them from full
index time.

## Retrieval quality and latency

| Mode | Recall@5 | Recall@10 | MRR | nDCG@10 | p50 | p95 | Failures |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Symbol only | `<value>` | `<value>` | `<value>` | `<value or not emitted>` | `<ms>` | `<ms>` | `<n>` |
| BM25 only | `<value>` | `<value>` | `<value>` | `<value or not emitted>` | `<ms>` | `<ms>` | `<n>` |
| Vector only | `<value>` | `<value>` | `<value>` | `<value or not emitted>` | `<ms>` | `<ms>` | `<n>` |
| Hybrid RRF | `<value>` | `<value>` | `<value>` | `<value or not emitted>` | `<ms>` | `<ms>` | `<n>` |
| Hybrid + reranker | `<value or not measured>` | `<value>` | `<value>` | `<value>` | `<ms>` | `<ms>` | `<n>` |

## Interpretation

- State whether symbol metrics cover all queries or an identifier-only subset.
- Separate cold initialization from warm latency.
- State how many observations formed each percentile and whether the machine
  had concurrent load.
- Discuss multilingual cases separately; do not claim parity from aggregate
  metrics.
- Describe negative results and regressions as prominently as improvements.
- If reranking was unavailable or lacked consent, write `not measured` rather
  than filling a baseline value.

## Privacy and failures

Confirm that the fixture was synthetic/public, no credential or source text was
logged, and no private corpus entered an artifact. Record provider HTTP/error
categories without response bodies or secrets. Link the exact machine-readable
evidence and state every omitted metric.
