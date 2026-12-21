# Index Format

The index is application-owned derived data, not a public interchange format.
Schema version 1 combines immutable generation manifests with embedded LanceDB
tables. Do not edit it manually.

## Directory layout

With the default configuration, the index root is:

```text
%LOCALAPPDATA%\codex-code-search-mcp\indexes\
├── registry.json
└── c\<codebase-id-hash>\
    ├── current.json
    ├── g\<generation-hash>\
    │   ├── manifest.json
    │   └── db\
    └── s\<generation-and-token>\
        └── ...staged data...
```

Directory components are server-generated hashes or validated opaque tokens;
repository names are never used as unchecked deletion paths.

`registry.json` maps stable codebase identities to active generations.
`current.json` is a small activation pointer containing the codebase ID,
generation, manifest path, manifest SHA-256, and activation time. The manifest
contains the readable codebase identity, file/chunk inventory, table names,
vector fingerprints, persisted include/exclude scan policy, Git cursor, counts,
and timestamps.

## Activation and recovery

One writer per codebase creates a staging generation under `s`, writes and
indexes every table, constructs the manifest, and validates row counts,
fingerprints, vector dimensions, table readiness, and file/chunk consistency.
Only then is the staging directory renamed into `g` and `current.json` updated
atomically. Readers open exactly the generation named by the validated pointer.

A failed or interrupted build is never selected by searching for the newest
directory. The prior valid generation remains readable. A bounded cleanup keeps
the active and configured prior generations; unreadable active metadata fails
closed instead of triggering automatic deletion.

## LanceDB tables

Each generation can contain:

- `chunks`: one row per lexical/source chunk with an FTS index over
  `searchText` for BM25 retrieval;
- `vec_<fingerprint-prefix>`: one copy of the chunk metadata plus a fixed-size
  float32 vector and the full 64-character fingerprint ID; and
- `git_history`: optional redacted commit records with an FTS index.

The chunk schema stores stable ID, codebase ID, relative path and Windows
case-folded path key, file/content hashes, language, symbol hierarchy, chunk
type, line range, signature, bounded comments/content/snippet/search text,
test-file flag, parser/chunker versions, ordinal, and oversized-unit segment.

Git rows store a stable record ID, commit/parent SHA, time, redacted author
metadata, subject/body, changed paths and change types, bounded safe excerpt,
commit type, insertions/deletions, and search text. Git-history indexing is
optional. A schema-versioned cursor records the last collected commit and scope;
an ancestry-safe update collects and merges only new bounded records, while
rewritten history triggers a bounded rebuild instead of guessing continuity.

## Stable chunk identifiers

Chunk IDs are SHA-256 over canonical identity fields: codebase ID, normalized
path key, language, chunk type, qualified symbol (or an anonymous start-line
fallback), duplicate ordinal, and oversized-unit segment. File and content
hashes are stored separately and do not define the ID. Named semantic units
therefore retain IDs across content edits and unrelated line movement, while an
anonymous unit can change identity when its fallback line moves. Hashes still
drive cache reuse and staleness decisions.

## Embedding fingerprints

The canonical fingerprint includes:

```json
{
  "provider": "local | openrouter",
  "model": "exact model identifier",
  "revision": "pinned or observed identity",
  "dimension": 384,
  "dtype": "runtime/output representation",
  "normalized": true,
  "queryPrefix": "",
  "documentPrefix": "",
  "chunkerSchemaVersion": 1
}
```

Canonical JSON is SHA-256 hashed to the fingerprint ID. Compatibility requires
the complete object and ID to match, not merely vector dimension. MiniLM and
Nemotron therefore use separate vector tables and can coexist without mixing.
Changing any fingerprint field or the chunker schema requires a separate vector
index or reindex.

## Migrations and portability

Unknown schema versions, inconsistent manifests, wrong hashes, malformed
vectors, or missing tables are corruption errors. This release has no in-place
schema migrator: retain the source repository, clear only the exact affected
derived index through the validated lifecycle command/tool, and rebuild.

LanceDB files and manifests are implementation data. Backing them up can help
for recovery on the same release, but copying active directories between
operating systems, application versions, or machines is not a supported
migration path. Reindexing from source is authoritative.
