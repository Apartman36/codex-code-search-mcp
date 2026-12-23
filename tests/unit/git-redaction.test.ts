import { describe, expect, it } from 'vitest';
import { searchGitHistoryLexically } from '../../src/git/lexical.js';
import { boundedRedactedGitText, redactGitHistoryText } from '../../src/git/redaction.js';
import type { GitHistoryRecord } from '../../src/types.js';

function makeGitRecord(overrides: Partial<GitHistoryRecord> = {}): GitHistoryRecord {
  return {
    id: 'git-record-1',
    codebaseId: 'sample',
    sha: 'a'.repeat(40),
    parentSha: '0'.repeat(40),
    committedAt: '2026-08-21T10:00:00Z',
    authorName: 'Example Author',
    authorEmail: '<redacted:author-email>',
    subject: 'fix(auth): rotate refresh token',
    body: 'Avoid replaying expired refresh tokens.',
    changedPaths: 'src/auth/refresh-token.ts',
    changeTypes: 'M',
    excerpt: '+rotateRefreshToken()',
    commitType: 'fix',
    insertions: 4,
    deletions: 1,
    searchText: 'fix(auth): rotate refresh token src/auth/refresh-token.ts rotateRefreshToken',
    ...overrides
  };
}

describe('Git history redaction', () => {
  it('redacts database URLs, GitHub tokens, truncated key headers, and bidi controls', () => {
    const dbUrl = ['mongodb+srv', '://app:dbsecret@cluster.example/prod'].join('');
    const token = ['ghu_', 'D'.repeat(24)].join('');
    const dsaHeader = '-----BEGIN ' + 'DSA PRIVATE KEY-----';
    const raw = `diff: ${dbUrl}\ntoken=${token}\n${dsaHeader}\u202e`;

    const result = redactGitHistoryText(raw);
    expect(result.text).not.toContain('dbsecret');
    expect(result.text).not.toContain(token);
    expect(result.text).not.toContain(dsaHeader);
    expect(result.text).not.toContain('\u202e');
    expect(result.findings).toEqual(['control-character', 'credential-url', 'github-token', 'private-key']);
  });

  it('bounds redacted Git text to the configured character maximum', () => {
    const token = ['sk-or-v1-', 'E'.repeat(24)].join('');
    const bounded = boundedRedactedGitText(`prefix ${token} ${'x'.repeat(200)}`, 40);

    expect(bounded.text.length).toBeLessThanOrEqual(40);
    expect(bounded.text.endsWith('…')).toBe(true);
    expect(bounded.text).not.toContain(token);
    expect(bounded.findings).toContain('openrouter-key');
  });
});

describe('Git history lexical fallback search', () => {
  it('ranks subject, path, and SHA prefix matches above body-only matches', () => {
    const subjectHit = makeGitRecord({
      id: 'subject-hit',
      sha: '1234567890abcdef'.padEnd(40, '0'),
      committedAt: '2026-08-20T10:00:00Z',
      subject: 'fix: backoff jitter',
      changedPaths: 'src/client/retry-policy.ts',
      searchText: '1234567890abcdef fix: backoff jitter src/client/retry-policy.ts'
    });
    const bodyHit = makeGitRecord({
      id: 'body-hit',
      sha: 'fedcba0987654321'.padEnd(40, '0'),
      committedAt: '2026-08-21T10:00:00Z',
      subject: 'chore: cleanup',
      changedPaths: 'docs/notes.md',
      searchText: 'fedcba0987654321 chore: cleanup mentions backoff'
    });

    const hits = searchGitHistoryLexically([bodyHit, subjectHit], 'backoff jitter', { limit: 5 });
    expect(hits.map(hit => hit.record.id)).toEqual(['subject-hit', 'body-hit']);
    expect(searchGitHistoryLexically([bodyHit, subjectHit], '   ')).toEqual([]);
  });
});
