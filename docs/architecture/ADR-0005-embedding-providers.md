# ADR-0005: Embedding Providers

## Status

Accepted on 2026-08-18.

## Context

The project needs a CPU-local option and an optional free remote model. The sole current free OpenRouter/NVIDIA endpoint logs/collects requests and must not receive confidential source by default.

## Options considered

- OpenRouter Nemotron only
- Local MiniLM only
- Local-first with explicit remote opt-in
- Paid commercial fallback

## Decision

Provide local `Xenova/all-MiniLM-L6-v2` embeddings as the privacy-preserving
default and the configured `:free` OpenRouter model (default
`nvidia/nemotron-3-embed-1b:free`) only when global policy and per-operation
source-transmission gates both allow it. Remote documents use `passage: `,
queries use `query: `, and vectors must be 2,048 dimensions. MiniLM vectors are
normalized and expected to be 384 dimensions.

OpenRouter requires a `:free` model suffix, uses NVIDIA-only provider order and
`allow_fallbacks: false`, and rejects paid-fallback configuration. OpenRouter
may change free endpoint availability, so ineligibility fails closed. Requests
are batched, bounded to three attempts, honor `Retry-After`, and use full-jitter
backoff. Terminal policy/auth/model/dimension failures do not retry. After final
failure the caller degrades; this release has no cross-request circuit breaker.

## Rationale

Local-first prevents accidental proprietary-code transmission. Explicit remote selection still permits stronger multilingual retrieval for repositories the user is authorized to send.

## Consequences

- A configured API key does not itself authorize code transmission.
- The standalone provider smoke is the only consent-policy exception; its input
  is a hard-coded harmless synthetic string and it never reads a repository.
- Provider failure falls back only to an existing matching local index or lexical mode.

## Risks

- MiniLM has limited multilingual/Russian quality.
- Free OpenRouter quotas and endpoints can change or disappear.
- Remote secret redaction cannot guarantee repository confidentiality.

## Rejected alternatives

Remote-by-default contradicts the endpoint's collection warning. Paid fallbacks violate the cost requirement. Automatic reindex during search is too expensive and surprising.
