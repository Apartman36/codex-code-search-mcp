# ADR-0006: Model Fingerprints and Index Isolation

## Status

Accepted on 2026-08-18.

## Context

Vectors from different models, revisions, dimensions, normalization rules, prefixes, or chunk schemas are incompatible even when their dimensions happen to match.

## Options considered

- One vector table with runtime provider swapping
- Dimension-only compatibility checks
- Full immutable embedding fingerprints with separate tables

## Decision

Fingerprint provider, exact model slug, known/research-derived revision, vector
dimension, dtype/quantization, normalization, query prefix, document prefix,
and chunker schema version. Canonical JSON is SHA-256 hashed for table/directory
names. The complete readable fingerprint remains in manifests/status, while
compact search results carry its 64-character ID.

Every vector query must select an active table whose complete fingerprint exactly equals the query provider fingerprint and whose generation matches the lexical index. Mismatch is a diagnostic error followed by local/lexical degradation, never a best-effort query.

## Rationale

Full fingerprints make compatibility explicit, prevent silent corruption, and give migrations/cache keys a stable boundary.

## Consequences

- Model, revision, dtype, prefix, normalization, dimension, or chunker changes require a new index.
- Nemotron and MiniLM tables coexist but never share queries.
- Manifests can preserve multiple provider indexes for the same lexical generation.

## Risks

- A research-derived revision behind a remote slug can drift because the live
  HTTP 403 response did not validate provider-side model identity.
- Canonicalization bugs could create duplicate fingerprints, so canonical JSON is unit-tested.

## Rejected alternatives

Dimension-only checks are unsafe. A shared table makes accidental cross-model queries too easy.
