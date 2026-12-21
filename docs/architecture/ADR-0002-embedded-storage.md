# ADR-0002: Embedded Storage

## Status

Accepted on 2026-08-18.

## Context

The server needs persistent lexical and vector search, metadata filtering, deletion, replacement, and crash-safe activation without any database service. A Windows spike confirmed LanceDB FTS/BM25, vector search, and deletion.

## Options considered

- LanceDB embedded storage
- SQLite plus a separate vector layer
- Flat JSON/Arrow files with in-memory indexes
- Qdrant, PostgreSQL/pgvector, or another service

## Decision

Use `@lancedb/lancedb@0.37.1`. Store a lexical chunk table plus one vector table per embedding fingerprint. Each codebase uses immutable generation directories. Full and incremental builds write a staging generation and atomically replace only the small active-manifest pointer after all tables and indexes validate.

## Rationale

LanceDB supplies local persistence, BM25 FTS, vector queries, filters, and Windows x64 binaries in one library. Generation activation preserves the last valid index after interruption and creates a clean schema-migration boundary.

## Consequences

- Incremental indexing reuses unchanged chunks and vectors but may rewrite storage into a new generation.
- Old generations are retained for bounded recovery and cleaned only after successful activation.
- The registry and manifests are JSON written through temp-file rename; bulk searchable data stays in LanceDB.

## Risks

- Large generation rewrites consume temporary disk space.
- LanceDB native logs and file locking must be tested for stdio purity and Windows behavior.
- FTS index creation may need rebuilding after changed rows.

## Rejected alternatives

SQLite duplicates LanceDB functionality and adds a second schema. Flat files make robust BM25/vector persistence harder. Service databases violate the no-service requirement.
