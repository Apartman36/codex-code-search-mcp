# Benchmark Methodology

Benchmarks must be reproducible, local, free of credentials, and based only on
the committed synthetic fixture in `tests/fixtures/sample-codebase`. Private
repositories and their queries must never be uploaded as CI artifacts or sent
to a remote provider.

## Environment record

Each machine-readable result records:

- timestamp, OS/build, CPU, Node version, and logical processor count;
- fixture file/chunk/query counts and the SHA-256 of the query dataset;
- the complete embedding fingerprint and its derived fingerprint ID;
- full-index wall time; and
- command, repetitions, warmup count, watcher state, and temporary-data policy.

The current harness does not infer a Git commit or dirty state and does not
shell out to npm. A release report should add those facts from the surrounding
verified checkout when they are available.

Do not compare measurements taken with different fingerprints or fixture/query
versions as if they were the same experiment.

## Retrieval quality

`tests/retrieval-evals/queries.json` defines English, Russian, exact-symbol,
duplicate-implementation, and hard-negative queries with relevant files and/or
symbols. Report at least Recall@5, MRR, and nDCG@10 for:

1. BM25 only;
2. exact symbol search where applicable;
3. local MiniLM only;
4. BM25 plus MiniLM RRF; and
5. the same fused candidates with reranking, only if a consented remote test is
   deliberately run.

Keep lexical, vector, fused, and reranker scores separate. A reranker may enter
`auto` only after executed fixture results improve Recall@5 or MRR without an
unacceptable latency or privacy regression.

## Performance

`npm run benchmark` uses a fresh temporary index and a monotonic clock. It
measures full-index wall time plus symbol, BM25, local-vector, and hybrid-RRF
query latency. Each of the 14 non-history queries contributes one observation
per mode; p50 and p95 are percentiles across that fixed query set.

This is a deterministic retrieval-quality run, not a sustained-load benchmark.
It does not currently claim scanner throughput, repeated warm distributions,
incremental-update latency, or failure-recovery timing. Future performance
experiments should add explicit warmups/repetitions, preserve the prior
generation when simulating failure, and retain their parameters in a separate
dated result.

## Commands

After installing and downloading the local model:

```powershell
npm ci
npm run model:verify
npm run benchmark
```

Remote smoke and reranking experiments are separate, manual, synthetic-only
activities. They are not part of the default benchmark or CI.

Use [RESULTS_TEMPLATE.md](RESULTS_TEMPLATE.md) for a dated human-readable report
and retain the benchmark's machine-generated JSON without manual edits.
