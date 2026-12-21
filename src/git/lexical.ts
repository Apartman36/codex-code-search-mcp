import type { GitHistoryRecord } from '../types.js';

export interface GitLexicalHit {
  record: GitHistoryRecord;
  score: number;
  matchedTerms: string[];
}

export interface GitLexicalSearchOptions {
  limit?: number;
}

function tokens(value: string): string[] {
  return value
    .normalize('NFKC')
    .toLocaleLowerCase('en-US')
    .split(/[^\p{L}\p{N}_./:@+-]+/u)
    .filter(token => token.length > 1);
}

/**
 * Deterministic in-memory lexical fallback. Persistent indexes should store
 * `record.searchText` in LanceDB FTS; this helper is useful before activation
 * and in tests.
 */
export function searchGitHistoryLexically(
  records: readonly GitHistoryRecord[],
  query: string,
  options: GitLexicalSearchOptions = {}
): GitLexicalHit[] {
  const queryTerms = [...new Set(tokens(query))];
  if (queryTerms.length === 0) return [];
  const limit = Math.max(1, Math.min(options.limit ?? 20, 100));

  return records
    .map(record => {
      const searchable = record.searchText.toLocaleLowerCase('en-US');
      const subject = record.subject.toLocaleLowerCase('en-US');
      const paths = record.changedPaths.toLocaleLowerCase('en-US');
      const matchedTerms: string[] = [];
      let score = 0;
      for (const term of queryTerms) {
        if (!searchable.includes(term)) continue;
        matchedTerms.push(term);
        score += 1;
        if (subject.includes(term)) score += 2;
        if (paths.includes(term)) score += 1.5;
        if (record.sha.startsWith(term)) score += 3;
      }
      if (searchable.includes(query.toLocaleLowerCase('en-US'))) score += 4;
      return { record, score, matchedTerms };
    })
    .filter(hit => hit.score > 0)
    .sort((left, right) => right.score - left.score || right.record.committedAt.localeCompare(left.record.committedAt))
    .slice(0, limit);
}
