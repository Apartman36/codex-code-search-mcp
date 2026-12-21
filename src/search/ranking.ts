import type { CodeChunk, RetrievalScores } from '../types.js';

export interface RankedChunk {
  chunk: CodeChunk;
  score: number;
}

export interface FusedChunk extends RetrievalScores {
  chunk: CodeChunk;
}

export interface FusionOptions {
  limit: number;
  rrfK?: number;
  maxPerFile?: number;
  includeTests?: boolean;
  testWeight?: number;
  query?: string;
  lexicalWeight?: number;
  vectorWeight?: number;
  symbolWeight?: number;
}

function rankMap(items: readonly RankedChunk[]): Map<string, { rank: number; score: number; chunk: CodeChunk }> {
  const result = new Map<string, { rank: number; score: number; chunk: CodeChunk }>();
  items.forEach((item, index) => {
    if (!result.has(item.chunk.id)) result.set(item.chunk.id, { rank: index + 1, score: item.score, chunk: item.chunk });
  });
  return result;
}

function normalizedIdentifier(value: string): string {
  return value.normalize('NFKC').trim();
}

function overlaps(left: CodeChunk, right: CodeChunk): boolean {
  if (left.pathKey !== right.pathKey) return false;
  const overlap = Math.max(0, Math.min(left.endLine, right.endLine) - Math.max(left.startLine, right.startLine) + 1);
  const shorter = Math.min(left.endLine - left.startLine + 1, right.endLine - right.startLine + 1);
  return shorter > 0 && overlap / shorter >= 0.7;
}

function stableCandidateOrder(left: FusedChunk, right: FusedChunk): number {
  return (
    right.fusedScore - left.fusedScore ||
    left.chunk.pathKey.localeCompare(right.chunk.pathKey, 'en') ||
    left.chunk.startLine - right.chunk.startLine ||
    left.chunk.id.localeCompare(right.chunk.id, 'en')
  );
}

export function reciprocalRankFusion(
  sources: {
    lexical?: readonly RankedChunk[];
    vector?: readonly RankedChunk[];
    symbol?: readonly RankedChunk[];
  },
  options: FusionOptions
): FusedChunk[] {
  const rrfK = options.rrfK ?? 60;
  const lexical = rankMap(sources.lexical ?? []);
  const vector = rankMap(sources.vector ?? []);
  const symbol = rankMap(sources.symbol ?? []);
  const allIds = new Set([...lexical.keys(), ...vector.keys(), ...symbol.keys()]);
  const query = normalizedIdentifier(options.query ?? '');
  const candidates: FusedChunk[] = [];
  for (const id of allIds) {
    const lexicalMatch = lexical.get(id);
    const vectorMatch = vector.get(id);
    const symbolMatch = symbol.get(id);
    const chunk = lexicalMatch?.chunk ?? vectorMatch?.chunk ?? symbolMatch?.chunk;
    if (chunk === undefined) continue;
    if (options.includeTests === false && chunk.isTest) continue;
    let fusedScore = 0;
    if (lexicalMatch !== undefined) fusedScore += (options.lexicalWeight ?? 1) / (rrfK + lexicalMatch.rank);
    if (vectorMatch !== undefined) fusedScore += (options.vectorWeight ?? 1) / (rrfK + vectorMatch.rank);
    if (symbolMatch !== undefined) fusedScore += (options.symbolWeight ?? 1.25) / (rrfK + symbolMatch.rank);
    if (query !== '' && normalizedIdentifier(chunk.symbol) === query) fusedScore += 0.05;
    if (query !== '' && normalizedIdentifier(chunk.qualifiedSymbol) === query) fusedScore += 0.04;
    if (query !== '' && normalizedIdentifier(chunk.relativePath).includes(query)) fusedScore += 0.01;
    if (chunk.isTest) fusedScore *= options.testWeight ?? 0.9;
    candidates.push({
      chunk,
      lexicalScore: lexicalMatch?.score ?? null,
      lexicalRank: lexicalMatch?.rank ?? null,
      vectorScore: vectorMatch?.score ?? null,
      vectorRank: vectorMatch?.rank ?? null,
      symbolScore: symbolMatch?.score ?? null,
      fusedScore,
      rerankerScore: null
    });
  }
  candidates.sort(stableCandidateOrder);
  const selected: FusedChunk[] = [];
  const perFile = new Map<string, number>();
  const maxPerFile = options.maxPerFile ?? 2;
  for (const candidate of candidates) {
    if ((perFile.get(candidate.chunk.pathKey) ?? 0) >= maxPerFile) continue;
    if (selected.some(existing => overlaps(existing.chunk, candidate.chunk))) continue;
    selected.push(candidate);
    perFile.set(candidate.chunk.pathKey, (perFile.get(candidate.chunk.pathKey) ?? 0) + 1);
    if (selected.length >= options.limit) break;
  }
  return selected;
}

export function applyRerankerScores(
  candidates: readonly FusedChunk[],
  scores: ReadonlyMap<string, number>
): FusedChunk[] {
  return candidates
    .map(candidate => ({ ...candidate, rerankerScore: scores.get(candidate.chunk.id) ?? null }))
    .sort((left, right) => {
      if (left.rerankerScore === null && right.rerankerScore !== null) return 1;
      if (left.rerankerScore !== null && right.rerankerScore === null) return -1;
      return (
        (right.rerankerScore ?? right.fusedScore) - (left.rerankerScore ?? left.fusedScore) ||
        stableCandidateOrder(left, right)
      );
    });
}
