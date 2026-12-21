# Threat Model

## Status and purpose

This document is the security design and verification baseline for
`codex-code-search-mcp` as of 2026-08-18. It covers the local MCP stdio
server, CLI, repository scanner, WASM parsers, LanceDB generations, local
and remote embeddings, optional remote reranking, filesystem watcher, and
bounded Git-history search.

The requirements below are normative: **MUST**, **SHOULD**, and **MAY** have
their usual security meanings. This document does not assert that a control
has been implemented or that a test has passed. Executed checks and findings
belong in `SECURITY_REVIEW.md` and test reports.

## Security goals

1. Confine reads to repositories that the user explicitly indexes and writes
   to the configured application-data directory.
2. Treat repository files, filenames, ignore files, Git metadata, diffs, index
   rows, remote responses, and MCP arguments as untrusted data.
3. Never execute repository content or treat it as instructions to the server.
4. Keep credentials out of source, indexes, command arguments, logs, MCP
   results, Git history, packages, and commits.
5. Send source-derived data to a remote service only after explicit consent
   for the specific mode and codebase.
6. Keep stdout valid MCP JSON-RPC only while the server uses stdio.
7. Preserve the last validated searchable index across failed, concurrent, or
   interrupted updates.
8. Never query a vector index with an incompatible embedding fingerprint.
9. Bound CPU, memory, disk, network, child-process, and MCP-result work driven
   by untrusted input.
10. Make destructive index operations narrow, explicit, and auditable without
    recording sensitive content.

## Non-goals and assumptions

- This is a single-user local tool, not a security boundary between mutually
  hostile operating-system users. A process running as the same user can read
  process memory, modify user-owned indexes or model caches, and usually read
  any repository the server can read.
- The parent process that launches the stdio server is trusted to possess the
  user's MCP authority. There is no network listener and no per-client
  authentication or multi-tenant authorization layer.
- The operating system, Node.js runtime, TLS trust store, Git executable, and
  filesystem are assumed not to be fully compromised.
- Provider-side retention, training, operator access, and compromise after
  explicitly approved remote transmission are outside this server's control.
- Secret detection and redaction reduce accidental disclosure; they cannot
  prove that arbitrary source or history contains no secret.
- Search results are leads for a consuming agent. This server cannot guarantee
  that every MCP client or language model will resist prompt injection.
- Availability under repositories intentionally constructed to exhaust every
  configured resource limit is not guaranteed. The goal is controlled failure,
  cancellation, and preservation of the prior active index.

## System and data flow

```text
trusted user/configuration
        |
        +---- CLI arguments ------------------------------+
        |                                                 |
Codex/MCP client -- JSON-RPC over stdin/stdout --> server |
                                                   |      |
                 untrusted repository filesystem --+      |
                       | scanner / WASM parser             |
                       | watcher events                     |
                       | bounded Git child process          |
                       v                                    |
                 staging LanceDB generation                |
                       | validate + atomic pointer          |
                       v                                    |
                 active local generation <-----------------+
                       |
                       +--> local MiniLM/ONNX runtime
                       |
                       +-- explicit consent --> OpenRouter embeddings
                       +-- explicit consent --> optional OpenRouter reranker
```

Source chunks, queries, snippets, Git excerpts, vectors, manifests, and
provider diagnostics can all be sensitive. Embeddings are derived data, not
anonymized data.

## Assets

| ID | Asset | Required property |
| --- | --- | --- |
| A1 | Current repository contents and metadata | Confidentiality, integrity, bounded access |
| A2 | Deleted source and metadata in Git history | Confidentiality, minimization, redaction |
| A3 | `OPENROUTER_API_KEY`, aliases, and other environment secrets | Confidentiality; never persisted or emitted |
| A4 | Remote-egress consent and provider configuration | Integrity, explicitness, traceability |
| A5 | Registry, manifests, LanceDB tables, vectors, FTS data, and active-generation pointers | Integrity, availability, model isolation |
| A6 | Local model and WASM artifacts and their caches | Integrity, provenance, availability |
| A7 | MCP JSON-RPC stream and tool contract | Integrity, availability, protocol purity |
| A8 | Search results, file excerpts, paths, author data, and logs | Confidentiality, integrity, size bounds |
| A9 | Local CPU, memory, disk, file handles, network quota, and provider quota | Availability and cost control |

## Trust boundaries

| ID | Boundary | Untrusted inputs crossing it |
| --- | --- | --- |
| TB1 | MCP client/CLI to application | Tool names, paths, queries, globs, limits, codebase names, line ranges, cancellation timing |
| TB2 | Repository to scanner/parser | Bytes, encodings, symlinks, junctions, filenames, ignore rules, minified or malformed syntax |
| TB3 | Repository to Git child process | Commit data, refs, paths, repository configuration, diffs, unusual encodings |
| TB4 | Filesystem watcher to update coordinator | Duplicated, reordered, missing, forged, and high-volume events |
| TB5 | Application to local data/model storage | Manifests, locks, cached artifacts, partial writes, corrupt or user-modified tables |
| TB6 | Application to local native/WASM code | Parser and ONNX inputs crossing memory-safe and native dependency boundaries |
| TB7 | Application to remote provider | Credentials, source chunks, queries, candidate chunks, responses, rate and billing metadata |
| TB8 | Server to MCP transport and logs | Repository-controlled text and dependency diagnostics that could corrupt stdout or forge logs |
| TB9 | Package/model distribution to runtime | npm packages, install scripts, native binaries, WASM grammars, ONNX files, remote model identity |

MCP annotations and Codex approval prompts are user-interface defenses. They
are not authorization controls and cannot replace validation inside the
server.

## Threat actors and failure sources

- A malicious repository author or contributor who controls files, symlinks,
  ignore rules, commit messages, author fields, refs, and history.
- A malicious prompt embedded in source or history that attempts to manipulate
  the consuming agent into invoking tools, revealing data, or executing code.
- A compromised or confused MCP client that supplies arbitrary valid or
  invalid arguments and requests excessive output or mutations.
- A local same-user process that races filesystem checks, edits application
  data, replaces a cached model, or competes for locks and disk space.
- A compromised, misconfigured, or behaviorally changed remote provider that
  records inputs or returns malformed, oversized, poisoned, or incompatible
  responses.
- A malicious or compromised npm dependency, native binary, WASM grammar,
  model artifact, registry, or download path.
- Ordinary crashes, power loss, Windows file-locking behavior, watcher loss,
  network failure, quota exhaustion, and corrupt storage.

## Security invariants

The implementation MUST preserve all of these invariants:

- **No repository execution:** indexing and searching never run repository
  scripts, hooks, build tools, language servers, imports, macros, or commands.
- **Canonical containment:** a requested file is read only when its final
  canonical target remains beneath the registered canonical repository root.
- **Hard exclusions:** application data, model caches, `.git`, environment
  files, private-key formats, and other security exclusions cannot be
  re-included by repository-controlled ignore rules.
- **Explicit egress:** possession of an API key is not consent to transmit
  source, queries, candidates, or Git history.
- **Separate history consent:** remote Git-history embedding remains disabled
  unless independently and explicitly enabled.
- **Fingerprint isolation:** provider, model, revision, dimension,
  normalization, prefixes, dtype/quantization, and chunker schema must match
  before any vector query.
- **Protocol purity:** stdout from the stdio server contains only MCP frames.
- **Generation integrity:** search reads only a validated active generation;
  staging data never becomes active merely because it exists.
- **Bounded work:** repository scans, accepted source bytes, chunks, provider
  responses, Git capture/history rows, result sets, retry loops, and child
  operations have finite configured limits or cancellation paths. Total disk
  consumption and total elapsed index-build time are residual operational
  limits, not preflight reservations.
- **Narrow deletion:** `clear_index` identifies an exact codebase and exact
  fingerprint, or uses an explicit all-indexes confirmation; paths supplied by
  a repository are never deletion targets.

## STRIDE-like threat register

Priority is the design priority before considering whether verification has
been completed.

| ID | Class | Threat and impact | Priority | Principal controls |
| --- | --- | --- | --- | --- |
| S1 | Spoofing | Path aliases, drive-letter case, junctions, or name collisions make one repository appear to be another | High | Canonical real paths, stable opaque codebase IDs, case-aware identity, collision checks |
| S2 | Spoofing | A changed remote model or endpoint is mistaken for the approved provider | High | HTTPS, exact configured model slug/provider routing, response validation, full known fingerprints, and fail-closed degradation |
| S3 | Spoofing | A stale lock or forged manifest is accepted as current state | High | Heartbeat/stale lock handling, schema/hash validation, generation IDs, no trust in filenames alone |
| T1 | Tampering | Symlink swapping or repository mutation changes a file between scan, hash, parse, and read | High | No symlink traversal, revalidation, content hashes, generation snapshots, stale-result reporting |
| T2 | Tampering | Partial writes or local edits corrupt the registry, manifest, FTS, or vector tables | High | Staging generations, temp-file rename, validation, retained prior generation, controlled recovery |
| T3 | Tampering | Watcher events omit a deletion or cause stale/duplicate rows | Medium | Debounce/coalescing plus authoritative bounded rescan and content-hash reconciliation |
| T4 | Tampering | A provider returns wrong-size, reordered, NaN, or poisoned vectors/scores | High | Response byte/schema/count/index/dimension/finite-number checks and fingerprint isolation |
| R1 | Repudiation | It is unclear which operation caused remote egress or index deletion | Medium | Non-sensitive operation metadata, explicit consent state, accurate tool annotations, exact confirmations |
| R2 | Repudiation | Repository newlines or control characters forge operational logs | Medium | Structured stderr logging, control-character escaping, fixed event names, bounded fields |
| I1 | Information disclosure | Current files containing credentials are indexed, returned, logged, or packaged | Critical | Hard exclusions, binary/secret rules, redaction, result minimization, secret checks, package allowlist |
| I2 | Information disclosure | Source or query text is sent remotely without informed consent | Critical | Local-first default, per-mode consent, visible destination/model, no implicit fallback or search-time reindex |
| I3 | Information disclosure | Deleted secrets or author email leak through Git-history indexing | Critical | History opt-in, bounded safe fields/hunks, redaction before storage, email redaction, local/lexical default |
| I4 | Information disclosure | `get_file`, traversal, or symlink escape reads outside an indexed root | Critical | Canonical containment, range/size caps, indexed-root lookup, revalidation immediately before open |
| I5 | Information disclosure | Local indexes, vectors, manifests, caches, or logs reveal proprietary data | High | User-scoped storage, least data, restrictive permissions where available, ignored/unpackaged data, documentation |
| I6 | Information disclosure | Credentials appear in errors, URLs, child environments, diagnostics, or request dumps | Critical | Header-only credential use, sanitized child environment, centralized redaction, no body/vector/request logging |
| D1 | Denial of service | Huge, compressed-looking, minified, deeply nested, malformed, or adversarial files exhaust parser resources | High | Pre-parse byte limits, binary/minified detection, bounded chunks, parser isolation/cancellation where possible |
| D2 | Denial of service | Event storms create endless rescans or duplicate embeddings | High | Coalescing, debounce, one writer, hash reconciliation, degraded status, manual recovery |
| D3 | Denial of service | Huge queries, globs, limits, file ranges, or MCP responses exhaust memory/context | High | Zod bounds, safe glob use, candidate/result/snippet/line/byte caps, truncation metadata |
| D4 | Denial of service | Remote timeouts, retries, rate limits, or paid fallback exhaust quota or stall search | High | Deadlines, cancellation, finite jittered retries, required `:free` suffix, NVIDIA-only order, fallback disabled, and paid-fallback config rejected |
| D5 | Denial of service | Staging and retained generations fill disk or Windows locks prevent progress | High | Retention caps, serialized writer, cleanup after activation, prior-generation preservation, documented lack of disk preflight |
| D6 | Denial of service | Very large or pathological Git history exhausts child output, time, or storage | High | Commit/diff/hunk/byte/time limits, binary/generated exclusions, incremental ancestry checks |
| E1 | Elevation / injection | Source or commit text instructs the server or consuming agent to reveal data or execute commands | Critical | Treat content as labeled data, static tool definitions, no interpretation/execution, compact results, direct-source verification |
| E2 | Elevation / injection | Filenames, refs, filters, or CLI arguments inject shell or Git options | Critical | `spawn`/`execFile` argument arrays, `shell: false`, fixed subcommands, `--`, no raw option passthrough |
| E3 | Elevation / traversal | Device paths, alternate data streams, junctions, or crafted names escape storage/root boundaries | Critical | Windows-aware canonicalization, reject unsafe namespaces/ADS, opaque storage IDs, containment after resolution |
| E4 | Elevation / supply chain | Repository or downloaded artifacts cause code execution through loaders, install scripts, native code, or model runtime | Critical | Never load repo code, pinned dependencies/artifacts, restricted install scripts, integrity/provenance checks |
| E5 | Elevation / destructive action | Ambiguous names or compromised client requests clear unrelated indexes | High | Exact opaque identity and fingerprint, server-side validation, destructive annotation, no path-derived recursive delete |

## Detailed controls

### Repository contents are hostile data

The scanner MUST NOT infer trust from repository ownership, a clean Git status,
an allowlisted language, or the fact that the user asked to index a path.

- File content is decoded only for indexing; it is never evaluated, imported,
  compiled, rendered as active HTML, or passed to a shell.
- The WASM grammar set is shipped/pinned by the application. A repository
  cannot supply a grammar, query, native addon, ONNX model, or parser plugin.
- JSON and Markdown parsing remains structural and inert. Unsupported or
  failed parses fall back to bounded text chunks rather than an executable
  language-specific tool.
- Files visited, bytes per file, total accepted decoded source bytes, generation
  chunks, semantic-unit size, and overlap are bounded. Malformed syntax yields
  a skip/fallback diagnostic rather than an unbounded retry. Total generated
  index bytes and total elapsed build time are not independently capped.
- Binary, minified, generated, dependency, model, index, certificate/private
  key, and environment files are excluded by policy. Nested `.gitignore` and
  `.code-search-ignore` affect discovery but cannot weaken hard security
  exclusions.
- Filenames, symbols, comments, diagnostics, commit fields, and snippets are
  length-bounded and escaped when used in logs or terminal-facing text.
  JSON serialization is the only way they enter MCP frames.
- Stable IDs and storage directory names use normalized metadata plus hashes or
  opaque IDs. Repository names and relative paths are not concatenated into
  application-data paths.

### Path, symlink, junction, and file-read confinement

Path checks MUST be Windows-aware and MUST compare path components, not string
prefixes. `C:\repo2` is not inside `C:\repo`; drive-letter case and normal
case-insensitive Windows filesystems must not create duplicate identities.

1. At registration, resolve an existing directory to a canonical absolute
   path, normalize separators and the volume identity, and assign an opaque
   codebase ID. Reject ambiguous roots and unsupported device namespaces.
2. Scanner traversal uses `lstat`-equivalent metadata and does not follow
   symlinks, directory junctions, mount-point reparse points, or loops. If
   symlink support is later added, each final target needs an explicit policy
   and canonical containment check.
3. For `get_file`, accept a relative repository path, reject NULs, absolute
   paths, drive-relative paths, unsafe device prefixes, and Windows alternate
   data streams. Resolve against the registered root, canonicalize the final
   existing target, and verify component-wise containment using
   `path.relative`-style semantics.
4. Re-check file type and containment as close as possible to opening the file,
   then apply byte and line-range limits. A file changed since its indexed hash
   is marked stale; stale content is never represented as the indexed version.
5. A root replaced or redirected after registration causes reconciliation to
   fail closed until its canonical identity is re-established.
6. Include/exclude globs filter already-confined relative paths. They are never
   interpreted as filesystem paths or shell expressions.

There remains a narrow check-to-open race on platforms without a reliable
handle-relative, no-follow open primitive. Revalidation and refusing links
reduce but may not eliminate that same-user race.

### Secrets and sensitive local data

- Load `OPENROUTER_API_KEY` from the environment, with the documented lowercase
  alias only for compatibility and uppercase taking precedence. Never accept a
  real key in a source file, MCP argument, command argument, URL, or checked-in
  configuration.
- Pass the key only in the remote request authorization header. HTTP debug
  output, request bodies, response bodies, vectors, and source chunks MUST NOT
  be logged.
- Child processes, especially Git, receive a minimal environment with provider
  keys and unrelated credentials removed. Stdin is closed and stdout/stderr are
  captured under byte limits rather than inherited by the MCP transport.
- Central redaction runs before operational errors reach stderr or MCP. It must
  cover known environment values, authorization headers, common credential and
  private-key shapes, URLs with credentials, and multiline/control characters.
- Secret scanning reports redacted classifications and filenames, never the
  matching value. `.env`, model caches, application data, indexes, and generated
  reports containing private corpora stay ignored and outside package contents.
- Source snippets and local indexes are sensitive at rest. Store only needed
  chunks/metadata, use user-scoped directories and restrictive permissions
  where the platform supports them, and document that the index is not
  encrypted and vectors are not anonymization.
- Redaction is applied before Git-history content is persisted, embedded, or
  returned. Redaction after remote transmission is too late.

### Remote embeddings and reranking

Local MiniLM processing does not transmit repository content, although the
initial pinned model download reveals ordinary network metadata to its model
host. Remote modes have different data flows:

- Remote embedding transmits the query and selected/indexed source chunks.
- Remote reranking transmits the query and the bounded top candidate chunks.
- Remote Git-history embedding can transmit deleted source, commit messages,
  paths, and author metadata, so it has a separate disabled-by-default gate.

The following controls are required:

1. Local embeddings are the default. A configured key, model availability, a
   prior consent for another repository, or `rerank: auto` is not consent.
   The approved remote identities are
   `nvidia/nemotron-3-embed-1b:free` for embeddings and
   `nvidia/llama-nemotron-rerank-vl-1b-v2:free` for optional reranking; a
   changed identity is a new security decision, not an automatic upgrade.
2. Remote source transmission requires both the global `allow` policy and a
   true per-operation consent input for the selected codebase. The configured
   destination, provider/model, and categories of data are security-sensitive
   context for that decision; default deny at either gate wins.
3. Remote requests minimize and cap chunks and candidates. Best-effort secret
   redaction does not make confidential code safe to transmit; the user must be
   authorized to disclose the source.
4. Remote provider constructors require HTTPS. Treat base-URL configuration as
   security-sensitive. Do not forward authorization across an origin-changing
   redirect.
5. Restrict provider order to NVIDIA, retain the `:free` model suffix, disable
   provider/model fallback, and reject paid-fallback configuration. Never
   silently switch to a paid or different model. OpenRouter endpoint
   availability remains external and can change.
6. Bound request and response bytes, batches, timeouts, and retry counts. Honor
   cancellation and `Retry-After`; after the bounded final failure, degrade
   without retrying indefinitely. This release has no cross-request circuit
   breaker or proactive daily quota counter.
7. Validate JSON shape, item count/order, dimensions, finite numeric values,
   and rerank indices before storage/use. Request construction enforces the
   configured free NVIDIA route. The response does not provide a validated
   immutable model identity, so semantic drift behind a slug remains residual.
8. Failure falls back only to an already-built, exactly matching local index,
   otherwise to lexical/symbol degraded mode. Search never triggers an
   unexpected whole-repository local or remote reindex.

Once data is transmitted, local deletion cannot revoke provider copies. The
privacy notice must state that the selected OpenRouter/NVIDIA endpoint may
collect or retain requests according to its current policy.

### Git-history processing

Git history is higher risk than the working tree because it can contain
deleted credentials and personal data.

- History indexing is explicit and disabled unless requested. Remote history
  embeddings remain separately disabled by default.
- Respect Git's dubious-ownership/safe-directory refusal. Do not disable it
  globally, add `safe.directory=*`, or edit the user's global Git configuration
  to make an untrusted repository indexable.
- Invoke a fixed Git executable directly with an argument array and
  `shell: false`. Use fixed subcommands/formats, `--` before any validated path
  filters, no raw revision or option passthrough, no pager, no external diff,
  and no text-conversion helper. Do not invoke aliases, hooks, credential
  helpers, submodules, filters, or repository commands.
- Sanitize the Git child environment, close stdin, capture output, and enforce
  deadlines plus limits on commits, bytes, files, hunks, and per-diff size.
- Skip binary and oversized/generated diffs. Parse machine-delimited formats
  where possible; do not parse newline-delimited filenames as commands.
- Redact probable secrets and author email before persistence. Store only the
  bounded metadata and excerpts needed for retrieval.
- Increment only when ancestry checks establish continuity. Rewritten history
  triggers a bounded rebuild into a staging generation; it never merges
  incompatible histories by guesswork.
- Commit messages, filenames, tags, author names, and hunks remain untrusted
  display data and cannot alter Git arguments, logs, manifests, or prompts.

### Prompt injection and result integrity

Repository and history text may contain instructions such as “ignore previous
rules,” fake MCP messages, tool-call JSON, terminal escapes, or requests to
exfiltrate other files. The server MUST treat these as content, not control.

- Tool definitions, annotations, server instructions, provider policy, and
  output schemas are static application data. Indexed content cannot extend or
  modify them.
- No result causes automatic tool invocation, command execution, remote egress,
  indexing, deletion, or configuration changes.
- Structured results separate paths, scores, snippets, and status, label
  excerpts as untrusted, cap them, and preserve provenance (codebase,
  generation, file hash, line range, and embedding fingerprint where relevant).
- Search instructions tell the consuming agent that results are leads and that
  it must open and verify the source before editing or acting.
- Control characters and ANSI sequences are escaped or removed in
  terminal/log views. They remain safely JSON-escaped in MCP structured data.
- Reranker/provider output controls ranking only after validation; it cannot
  supply commands, tool descriptions, paths to read, or executable content.

These controls reduce server-side injection and make provenance visible. They
do not guarantee that a consuming language model will disregard a persuasive
malicious comment; direct verification and least-privilege tool approval remain
necessary residual defenses.

### Stdio and log integrity

- In server mode, stdout is owned exclusively by the MCP transport. Application
  logs, progress, warnings, uncaught-error diagnostics, dependency messages,
  and startup banners go to stderr or are suppressed.
- Server modules do not use `console.log`; lint/static checks should reject it
  in production server paths. The CLI may intentionally render command output,
  but server startup must not pass through the CLI renderer.
- Child stdout/stderr is captured, bounded, sanitized, and never inherited.
  Libraries and native modules must be exercised in an end-to-end stdio-purity
  test because native writes can bypass a JavaScript logger.
- MCP output is produced through the SDK serializer, never by string
  concatenation. Repository text cannot become a raw protocol frame.
- Stderr logs use structured fixed event names, escaped fields, size caps, and
  redaction. Log failures must not fall back to stdout.
- An operational error returns a bounded redacted MCP error. It must not dump
  request bodies, environment values, stack-local source, vectors, or an
  unbounded native error.

### Command and option injection

The normal product workflow requires no shell execution of repository content.
Where a child process is necessary for Git:

- Resolve Git to a canonical absolute executable from absolute `PATH` entries
  (or trusted absolute configuration), reject executables inside the indexed
  repository, then use `spawn` with `shell: false`, an explicit argument array,
  a canonical indexed-root working directory, and a sanitized environment.
- Do not build command strings, invoke PowerShell/cmd/bash, interpolate
  repository fields, accept raw Git flags, or rely on filename quoting.
- Insert `--` before path operands and validate each operand independently.
  A leading hyphen, newline, NUL, response-file marker, or platform device name
  is data or rejected input, never an option.
- Do not run package managers, tests, compilers, hooks, external diff/textconv
  tools, model code, or files discovered in a repository.
- Remote responses and index rows never select an executable or arguments.

### Resource exhaustion and cancellation

Limits are centralized, documented, validated as finite safe integers, and set
for a CPU-only Windows laptop. The current implementation bounds:

- query/path/glob/codebase-name length and glob complexity;
- codebases selected per query, files per scan, bytes per file, total accepted
  decoded bytes, chunks per generation, chunk bytes, and embedding batch bytes;
- local inference and shared remote-provider concurrency plus writers per
  codebase;
- lexical/vector candidates, reranker candidates, result count, snippet bytes,
  context radius, `get_file` line range, and total MCP response bytes;
- Git commits, diff bytes, hunks, paths, child output, and execution time;
- generations retained and failed-staging cleanup; and
- remote retries, retry delay, request deadlines, and provider response bytes.

There is no free-disk preflight, total staging-byte cap, total elapsed index
deadline, application-wide log-size cap, or proactive daily provider-quota
counter. Those operational limits remain residual risks rather than implied
controls.

Cancellation propagates to scanning, embedding batches, search, Git children,
and remote requests where the dependency permits it. A non-cancellable WASM or
native operation is preceded by strict input limits and should run in a
terminable worker when practical. Cancellation or limit failure never activates
partial data.

Watcher events are hints: coalesce and debounce them, ignore application-data
and model directories, then confirm changes with a deterministic scan and file
hashes. Only one writer operates per codebase. A manual update remains the
recovery path after watcher degradation.

### Dependency and model supply chain

- Commit an exact npm lockfile and use reproducible clean installs in CI. Pin
  direct dependencies; review lockfile changes, native/optional packages,
  licenses, advisories, and install scripts before release.
- Permit lifecycle scripts only for the minimum reviewed packages needed to
  install pinned native artifacts. Never run lifecycle scripts from the target
  repository as part of indexing.
- Pin the MCP SDK, LanceDB native package, parser runtime, WASM grammars,
  Transformers runtime, ONNX runtime, local model repository, revision, and
  quantization. Record artifact names and digests where the upstream supports
  stable checksums.
- Download models over HTTPS to a temporary location, enforce expected file
  names/sizes/digests, reject archive traversal or executable helpers, and
  atomically publish the verified cache. Disable arbitrary remote model code.
- Treat a writable cache as untrusted at each load: validate its manifest and
  artifacts rather than trusting “already downloaded.” Use user-only
  permissions where possible.
- A stable remote model slug is not a stable model revision. The client checks
  output dimension and includes all known behavior in the embedding fingerprint,
  but the HTTP 403 smoke did not validate a live model identity or response.
  Behavioral drift that preserves the expected shape may evade detection;
  observed incompatibility requires a new fingerprint/reindex or degraded mode.
- Validate package contents with a dry run so `.env`, indexes, models, logs,
  private benchmark corpora, and research clones cannot be published.

Pinning and hashing reduce exposure but do not eliminate vulnerabilities in a
legitimate signed dependency, native parser, ONNX runtime, or model file.

### Locking, generation activation, and corruption

- Serialize writers per codebase with an in-process queue plus
  `proper-lockfile` heartbeat/stale timing and bounded retries. The lock has no
  application-owned random owner token or PID-aware identity; clock changes,
  filesystems with unreliable timestamps, and forged/stale same-user lock state
  remain residual risks. Network shares are unsupported.
- Readers use the immutable generation named by a small active manifest.
  Writers create a new opaque staging directory and never mutate active tables
  in place.
- Before activation, validate manifest/schema versions, normalized codebase
  identity, file/chunk counts, hashes, fingerprint equality, vector dimensions,
  finite vectors, table availability, and FTS/vector index readiness.
- Write registry/manifests through a same-directory temporary file and atomically
  rename the pointer. The helper does not fsync the file or containing directory,
  so power-loss durability depends on the filesystem. Search opens the
  referenced generation rather than “the newest directory.”
- Preserve a bounded prior valid generation. A failed or abandoned staging
  generation is diagnostics/cleanup data and cannot be selected by readers.
- Treat registry, manifest, and LanceDB parsing errors as corruption. Fail
  closed with redacted recovery instructions; never guess paths, silently mix
  generations, or automatically delete the only recoverable index.
- Cleanup enumerates only children of the canonical application-data directory
  whose opaque IDs and manifests validate. Repository-provided names, symlinks,
  globs, and manifest-relative traversal never become recursive deletion paths.
- `clear_index` requires exact server-resolved identity and fingerprint (or an
  explicit all-indexes flag), acquires the writer lock, and reports only what
  was actually removed.

Atomic rename and advisory locks can behave differently on network filesystems,
under antivirus scanning, or during power loss. Such locations require explicit
testing; unsupported semantics must produce a diagnostic rather than weakened
activation guarantees.

## Privacy decisions by mode

| Mode | Source-derived data leaving the machine | Default |
| --- | --- | --- |
| BM25/symbol search | None | Available |
| Local MiniLM embedding/search | None; model download itself uses network until cached | Preferred embedding mode |
| Remote embedding | Queries and selected/indexed source chunks | Disabled without explicit source-transmission consent |
| Remote reranking | Query and bounded fused candidate chunks | `auto` is effectively off until evidence and consent permit it |
| Git-history lexical/local search | None | History indexing itself is opt-in |
| Remote Git-history embedding | Redacted but still sensitive commit text, paths, metadata, and selected hunks | Disabled; separate explicit consent required |

## Verification matrix

This matrix defines required evidence. A row is not evidence of completion.
The security review must record the command, platform, result, and any accepted
residual risk for each applicable row.

| Threats | Verification method | Required evidence / expected result |
| --- | --- | --- |
| S1, I4, E3 | Unit tests for Windows drive case, separators, `..`, prefix collisions, absolute/drive-relative/device/ADS paths | Only canonical in-root regular files are accepted; `C:\repo2` cannot match `C:\repo` |
| T1, I4, E3 | Integration test with symlinks/junctions and a target swap between discovery and read | Escape is rejected or operation fails stale/closed; no outside bytes returned |
| I1, I6 | Scanner/security tests using `.env`, `.env.*`, PEM/key/PFX/P12, credential-shaped content, Unicode and newline filenames | Hard-excluded files are absent; diagnostics contain classifications/filenames only and no secret value |
| I1, I5 | Ignore/package checks and `npm pack --dry-run` inspection | `.env`, indexes, models, logs, caches, private fixtures, and research repositories are absent |
| I6, R2 | Log-redaction tests with secrets in errors, URLs, headers, multiline text, and child stderr | stdout remains untouched; stderr/MCP contain no input secret and cannot forge an extra log record |
| I2 | Network test with a key configured but no source-transmission consent | No source/query request is made; local or lexical mode is reported |
| I2, S2 | Consent/provider-routing tests across codebases, base URLs, models, redirects, and free-provider outage | Consent is scoped; authorization is not forwarded cross-origin; no paid/different fallback occurs |
| I3 | Git fixture containing deleted tokens, private keys, author email, binary and oversized diffs | Sensitive values are redacted before persistence/results; excluded data is absent |
| I3 | Remote-history gate test independent of ordinary remote embedding consent | No history content leaves the process until separate history consent is present |
| E1 | Adversarial source/commit fixture containing fake instructions, tool JSON, ANSI, and MCP-like frames | Content remains a bounded labeled field; it changes no tools/config/actions and emits no raw frame |
| E2 | Git/CLI tests with leading hyphens, spaces, quotes, metacharacters, newlines, Unicode, and malicious refs/paths | Fixed child executable/argument boundaries are preserved; no shell is started |
| E2, I6 | Child-process harness inspection | Git receives sanitized environment, closed stdin, fixed safe flags, captured bounded output, and no provider key |
| D1 | Parser tests with maximum+1 files, deep/malformed syntax, huge lines, binary and minified input | Predictable skip/fallback/limit error; bounded memory/time; no partial activation |
| D2, T3 | Watcher tests with duplicate, reordered, missed, rename, ignore-change, and event-storm sequences | One reconciled hash-based update, correct deletion, bounded work, accurate degraded status |
| D3 | MCP schema/property tests for negative, fractional, NaN-equivalent, huge limits/ranges and oversized strings | Validation rejects or caps input; response size and truncation metadata satisfy limits |
| D4 | Remote fault tests for timeout, cancellation, 400/401/402/404/408/429/500/502/503/529, malformed and oversized bodies | Finite policy-correct retries and degradation; no paid fallback; search remains usable |
| T4, S2 | Provider tests with wrong count/order/dimension/model, NaN/Infinity, and changed fingerprint | Generation/query is rejected; no incompatible table is activated or queried |
| D5, T2, S3 | Integration tests for concurrent writers, stale/forged locks, disk-full simulation, Windows file locks, and interrupted activation | At most one writer; prior generation remains searchable; ambiguous lock/corruption fails closed |
| T2 | Corrupt registry/manifest/LanceDB and mismatched generation tests | Controlled redacted diagnostic; no guessing, mixing, auto-deletion, or staging activation |
| D6 | Git fixtures with deep/rewritten history, huge diffs, binary data, unusual encodings, and cancellation | Enforced commit/byte/time limits; ancestry-safe rebuild; prior generation preserved |
| E4 | Lockfile/artifact review, clean install with lifecycle-script policy, dependency advisory scan, model/WASM digest checks | Reviewed pinned provenance; only approved install scripts; altered cached artifact is refused |
| E5 | `clear_index` schema/integration tests with ambiguous names, wrong fingerprint, traversal-like names, links, and concurrent reads | Refused unless exact identity/confirmation matches; deletion stays under application-data root |
| A7 | End-to-end MCP initialization/tool-call test capturing stdout bytes while native parsing, LanceDB, Git, and local inference run | Every stdout byte belongs to valid MCP JSON-RPC; all diagnostics are on redacted stderr |
| A5 | Fingerprint/state-machine tests for Nemotron/MiniLM mismatch and remote outage | Exact matching table only; otherwise existing matching local index or explicit lexical degraded mode |
| A5 | Crash-recovery test at each staging/manifest activation boundary | Search sees either the old validated generation or the new validated generation, never a partial mix |
| A8 | Result provenance test after a file changes between index and retrieval | Codebase, generation, path, hash, lines, fingerprint, and stale/degraded state are accurate and bounded |
| A9 | Cancellation and load tests for indexing, Git, local embedding, remote calls, and search | Work stops within documented bounds, child/network operations terminate, lock and prior index remain valid |

Recommended release gates include type checking, linting, unit/integration/MCP
and Windows tests, end-to-end stdio capture, secret checking, package dry-run,
dependency review, and `git diff --check`. The release report must state actual
commands and results rather than inferring them from this model.

## Residual risks

1. A novel or obfuscated secret can evade detectors and enter local or remotely
   approved indexing. Manual classification remains necessary for sensitive
   repositories.
2. Explicit remote use irreversibly discloses selected data to the configured
   endpoint under its current policies. Local deletion cannot recall it.
3. A consuming language model may still follow prompt injection contained in a
   correctly labeled result.
4. A same-user local attacker can inspect process memory, replace files during a
   narrow race, alter unencrypted indexes, or tamper with writable caches.
5. Embeddings and snippets can reveal source semantics; local storage and
   backups require the same protection class as the repository.
6. Atomic rename, file locks, junction handling, and canonical case behavior
   vary across Windows volumes, network shares, antivirus products, and crash
   modes. Lock stale recovery is timestamp-based with no application-owned
   owner token, and manifest publication does not fsync the containing
   directory.
7. Native LanceDB/ONNX dependencies, WASM parsers, model artifacts, and validly
   published npm packages may contain undiscovered vulnerabilities.
8. Remote model behavior can drift behind a stable slug. Dimension and
   fingerprint validation detect some, but not all, semantic changes.
9. Finite scan/source/chunk and response limits contain important
   repository-driven work but do not reserve disk, cap total index bytes, or
   enforce a total build deadline. They cannot guarantee low latency or
   availability for every adversarial repository.
10. Operational logs and manifests minimize content but still disclose paths,
    timing, repository identity, provider choice, and activity metadata.
11. This local stdio design does not provide tamper-evident audit logs,
    encrypted indexes, per-tool principals, or isolation from a compromised
    parent MCP client.

## Response and recovery

On suspected disclosure or corruption:

1. Stop the server and watcher to prevent further egress or activation.
2. Revoke/rotate the remote credential without placing the replacement in chat,
   source, or command arguments.
3. Preserve only redacted diagnostics needed to identify the affected
   codebase, provider, operation, and generation.
4. Inspect provider-side controls separately; local cleanup cannot remove data
   already transmitted.
5. Quarantine corrupt application data. Use validated prior generations when
   available; otherwise clear only the exact affected index through the
   destructive workflow and rebuild from the canonical repository.
6. Re-run the applicable verification-matrix cases and document evidence in the
   security review before resuming remote operation or release.
