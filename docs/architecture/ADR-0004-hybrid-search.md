# ADR-0004: Hybrid Search

## Status

Accepted on 2026-08-18.

## Context

Dense retrieval is weak for exact identifiers, while lexical retrieval misses paraphrased behavior and multilingual queries. Scores from BM25 and vector distance are not directly comparable.

## Options considered

- Vector-only retrieval
- BM25-only retrieval
- Weighted normalized-score addition
- Reciprocal Rank Fusion (RRF)

## Decision

Collect exact/fuzzy symbol/path signals, LanceDB BM25 FTS, and a compatible
vector query when available. Retrieve at least 30 candidates per active channel,
fuse with weighted RRF (`k=60`), apply exact-symbol/path boosts, collapse highly
overlapping chunks, and select at most two leads per file with deterministic
tie-breaking. Return eight leads by default (caller-bounded from 1 through 50)
and compact per-channel score diagnostics.

Vector unavailability produces explicit lexical/symbol degraded mode. Reranking, when enabled, consumes at most the top 20 fused candidates and may never make ordinary search fail.

## Rationale

RRF is robust to unlike score scales, cheap, explainable, and deterministic. Separate exact matching preserves rare identifiers and configuration keys.

## Consequences

- Search can remain useful with no embedding provider.
- Result objects expose channel ranks/scores, fused score, fingerprint, freshness, and degraded state.
- Exact identifier workflows use the separate `search_symbol` path, which can
  return both definitions and likely textual references.

## Risks

- Fixed candidate counts can be suboptimal for very small or very large repositories.
- FTS tokenization may split code identifiers poorly; symbol/path fields compensate.

## Rejected alternatives

Vector-only and BM25-only modes fail important query classes. Weighted addition requires fragile cross-model score calibration.
