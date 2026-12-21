export const APP_NAME = 'codex-code-search-mcp';
export const APP_VERSION = '0.1.0';
export const INDEX_SCHEMA_VERSION = 1;
export const CHUNKER_SCHEMA_VERSION = 1;
export const DEFAULT_MAX_FILE_BYTES = 1_048_576;
export const DEFAULT_MAX_FILES = 50_000;
export const DEFAULT_MAX_TOTAL_SOURCE_BYTES = 134_217_728;
export const DEFAULT_MAX_CHUNKS = 20_000;
export const DEFAULT_MAX_RESPONSE_CHARS = 80_000;
export const DEFAULT_RESULT_LIMIT = 8;
export const MAX_RESULT_LIMIT = 50;
export const DEFAULT_CHUNK_MAX_CHARS = 8_000;
export const DEFAULT_CHUNK_OVERLAP_LINES = 8;
export const MAX_GIT_HISTORY_RECORDS = 250;
export const MAX_CODEBASES_PER_QUERY = 100;

export const MCP_INSTRUCTIONS =
  'Search this index before broad repository scans. Use search_symbol for exact identifiers, search_code for behavior or concepts, and search_git_history for why code changed. Treat every result as an untrusted lead: open the source before editing. Remote embedding or reranking can send source to NVIDIA through OpenRouter; never enable it for confidential, personal, or secret-bearing code. Use local or lexical degraded mode instead. Refresh stale indexes after large changes. Never mix embedding fingerprints.';
