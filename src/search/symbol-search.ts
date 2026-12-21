import type { CodeChunk } from '../types.js';
import type { RankedChunk } from './ranking.js';

function splitIdentifier(value: string): string[] {
  return value
    .replace(/([a-z0-9])([A-Z])/gu, '$1 $2')
    .split(/[^\p{L}\p{N}$]+/u)
    .filter(Boolean);
}

const MAX_FUZZY_IDENTIFIER_LENGTH = 128;

function boundedLevenshtein(left: string, right: string, maximumDistance: number): number {
  if (left === right) return 0;
  if (left.length === 0) return right.length;
  if (right.length === 0) return left.length;
  if (Math.abs(left.length - right.length) > maximumDistance) return maximumDistance + 1;
  let previous = Array.from({ length: right.length + 1 }, (_, index) =>
    index <= maximumDistance ? index : maximumDistance + 1
  );
  for (let leftIndex = 0; leftIndex < left.length; leftIndex += 1) {
    const current = Array.from({ length: right.length + 1 }, () => maximumDistance + 1);
    current[0] = leftIndex + 1;
    const start = Math.max(0, leftIndex - maximumDistance);
    const end = Math.min(right.length - 1, leftIndex + maximumDistance);
    let rowMinimum = maximumDistance + 1;
    for (let rightIndex = start; rightIndex <= end; rightIndex += 1) {
      const substitution = (previous[rightIndex] ?? 0) + (left[leftIndex] === right[rightIndex] ? 0 : 1);
      const distance = Math.min(
        (current[rightIndex] ?? maximumDistance + 1) + 1,
        (previous[rightIndex + 1] ?? maximumDistance + 1) + 1,
        substitution
      );
      current[rightIndex + 1] = distance;
      rowMinimum = Math.min(rowMinimum, distance);
    }
    if (rowMinimum > maximumDistance) return maximumDistance + 1;
    previous = current;
  }
  return previous[right.length] ?? maximumDistance + 1;
}

export function symbolScore(chunk: CodeChunk, rawQuery: string): number {
  const query = rawQuery.normalize('NFKC').trim();
  if (query === '') return 0;
  const symbol = chunk.symbol.normalize('NFKC');
  const qualified = chunk.qualifiedSymbol.normalize('NFKC');
  const lowerQuery = query.toLocaleLowerCase('en-US');
  const lowerSymbol = symbol.toLocaleLowerCase('en-US');
  const lowerQualified = qualified.toLocaleLowerCase('en-US');
  if (symbol === query) return 10;
  if (qualified === query) return 9.5;
  if (lowerSymbol === lowerQuery) return 8;
  if (lowerQualified === lowerQuery) return 7.5;
  if (symbol.startsWith(query)) return 6;
  if (lowerSymbol.startsWith(lowerQuery)) return 5;
  if (lowerSymbol.includes(lowerQuery) || lowerQualified.includes(lowerQuery)) return 4;
  const symbolTokens = splitIdentifier(symbol).map(token => token.toLocaleLowerCase('en-US'));
  const queryTokens = splitIdentifier(query).map(token => token.toLocaleLowerCase('en-US'));
  if (queryTokens.length > 0 && queryTokens.every(token => symbolTokens.includes(token))) return 3;
  if (lowerSymbol.length > MAX_FUZZY_IDENTIFIER_LENGTH || lowerQuery.length > MAX_FUZZY_IDENTIFIER_LENGTH) return 0;
  const maximum = Math.max(lowerSymbol.length, lowerQuery.length);
  const maximumDistance = Math.max(2, Math.floor(maximum * 0.3));
  const distance = boundedLevenshtein(lowerSymbol, lowerQuery, maximumDistance);
  if (maximum > 0 && distance <= maximumDistance) return 2 * (1 - distance / maximum);
  return 0;
}

export function rankSymbols(chunks: readonly CodeChunk[], query: string, limit = 30): RankedChunk[] {
  return chunks
    .map(chunk => ({ chunk, score: symbolScore(chunk, query) }))
    .filter(candidate => candidate.score > 0)
    .sort(
      (left, right) =>
        right.score - left.score ||
        left.chunk.pathKey.localeCompare(right.chunk.pathKey, 'en') ||
        left.chunk.startLine - right.chunk.startLine
    )
    .slice(0, limit);
}
