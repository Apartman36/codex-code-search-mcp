# ADR-0009: Git History Security

## Status

Accepted on 2026-08-18.

## Context

Historical diffs can explain changes but frequently contain deleted credentials and personal metadata. Repository contents and commit text are untrusted data.

## Options considered

- No history search
- Embed history remotely by default
- Lexical/local history indexing with bounded redacted excerpts
- Invoke Git through a shell command string

## Decision

Index commit SHA/parent/date, redacted author metadata, subject/body, changed
paths/status, size statistics, and bounded text hunks after binary/size filtering
and secret redaction. The initial release retrieves history with local BM25
only; it reports `semanticScore: null`. The remote-history configuration gate is
reserved and defaults off, but no remote or local vector history path is exposed
by this release.

Invoke Git directly with argument arrays and `shell: false`; never interpolate
repository data into a shell. Increment from the manifest cursor and merge
records when ancestry permits; bounded-rebuild history when it does not. Treat
all returned text as untrusted evidence, never instructions.

## Rationale

Lexical/local search provides useful archaeology without transmitting deleted secrets. Direct process arguments reduce injection risk.

## Consequences

- Author email is redacted by default.
- Probable secrets are replaced with typed redaction markers before storage or output.
- History queries rely on lexical overlap; semantic Git retrieval is a documented
  limitation rather than an implicit network fallback.

## Risks

- Secret detectors have false negatives and positives.
- Large or rewritten histories require bounded rebuilds.
- Git output decoding and unusual filenames need Windows/Unicode tests.

## Rejected alternatives

Remote-by-default history indexing is too risky. Omitting history loses a required workflow. Shell command construction creates avoidable injection exposure.
