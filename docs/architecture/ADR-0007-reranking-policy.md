# ADR-0007: Reranking Policy

## Status

Accepted on 2026-08-18.

## Context

OpenRouter currently offers `nvidia/llama-nemotron-rerank-vl-1b-v2:free`, and NVIDIA explicitly supports text-only inputs. Published gains concern visual-document retrieval rather than source code, and the endpoint collects request data.

## Options considered

- Always rerank
- Never implement reranking
- `off | on | auto` with evidence-gated auto behavior

## Decision

Implement the exact `:free` reranker behind `off`, `on`, and `auto`. `auto`
remains effectively off until an executed code-search evaluation shows improved
Recall@5 or MRR without unacceptable latency. Explicit `on` requires both
remote-source-transmission gates. Restrict provider order to NVIDIA, disable
fallbacks, reject paid-fallback configuration, bound candidates/context, and
fall back to RRF on every error or endpoint-availability change.

## Rationale

Availability and text support are insufficient evidence of code-search value. Evidence-gated behavior prevents latency, privacy, and quality regressions.

## Consequences

- Benchmark results, not model marketing, control future auto enablement.
- Reranker scores are reported separately and never replace base retrieval diagnostics.
- Remote reranking transmits the query and selected candidate chunks.

## Risks

- Benchmark fixtures may not generalize to every codebase.
- A changing remote model behind a stable slug can alter ranking.

## Rejected alternatives

Always-on reranking is unjustified and privacy-invasive. Omitting the provider would prevent explicit evaluation and future evidence-based enablement.
