import { sanitizeLogText } from '../security/redaction.js';

export interface BoundedJson {
  text: string;
  truncated: boolean;
  originalChars: number;
}

function json(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

interface CloneState {
  remaining: number;
  truncated: boolean;
  seen: WeakSet<object>;
}

function boundedClone(value: unknown, state: CloneState, depth = 0): unknown {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') {
    state.remaining -= 8;
    return value;
  }
  if (typeof value === 'string') {
    const take = Math.max(0, Math.min(value.length, state.remaining));
    state.remaining -= take;
    if (take < value.length) state.truncated = true;
    return take < value.length ? `${value.slice(0, take)}…` : value;
  }
  if (typeof value === 'undefined' || typeof value === 'function' || typeof value === 'symbol') return null;
  if (typeof value === 'bigint') return value.toString();
  if (depth >= 20 || state.remaining <= 0) {
    state.truncated = true;
    return '<truncated>';
  }
  if (state.seen.has(value)) {
    state.truncated = true;
    return '<circular>';
  }
  state.seen.add(value);
  try {
    if (Array.isArray(value)) {
      const output: unknown[] = [];
      const count = Math.min(value.length, 1_000);
      for (let index = 0; index < count && state.remaining > 0; index += 1) {
        output.push(boundedClone(value[index], state, depth + 1));
      }
      if (output.length < value.length) state.truncated = true;
      return output;
    }
    const output: Record<string, unknown> = {};
    let count = 0;
    for (const key in value) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
      if (count >= 1_000 || state.remaining <= 0) {
        state.truncated = true;
        break;
      }
      state.remaining -= key.length + 4;
      output[key] = boundedClone((value as Record<string, unknown>)[key], state, depth + 1);
      count += 1;
    }
    return output;
  } finally {
    state.seen.delete(value);
  }
}

/**
 * Bounds a JSON tool response while keeping it syntactically valid. Oversized
 * values become a small envelope containing a textual preview; the original
 * JSON is never cut directly on the wire.
 */
export function boundedJson(value: unknown, maxChars: number): BoundedJson {
  const state: CloneState = {
    remaining: Math.max(1_024, maxChars * 2),
    truncated: false,
    seen: new WeakSet()
  };
  const serialized = json(boundedClone(value, state));
  if (!state.truncated && serialized.length <= maxChars) {
    return { text: serialized, truncated: false, originalChars: serialized.length };
  }

  const originalChars = Math.max(serialized.length, maxChars + 1);

  const minimumEnvelope = json({
    truncated: true,
    originalChars,
    originalSizeKnown: !state.truncated,
    maxResponseChars: maxChars,
    notice: 'Response exceeded the configured limit. Narrow the query, reduce the result limit, or request a bounded line range.',
    preview: ''
  });
  if (minimumEnvelope.length > maxChars) {
    const fallback = json({ truncated: true, originalChars });
    return {
      text: fallback.length <= maxChars ? fallback : '{}',
      truncated: true,
      originalChars
    };
  }

  let previewLength = Math.max(0, maxChars - minimumEnvelope.length - 8);
  let text = minimumEnvelope;
  while (previewLength >= 0) {
    text = json({
      truncated: true,
      originalChars,
      originalSizeKnown: !state.truncated,
      maxResponseChars: maxChars,
      notice: 'Response exceeded the configured limit. Narrow the query, reduce the result limit, or request a bounded line range.',
      preview: serialized.slice(0, previewLength)
    });
    if (text.length <= maxChars) break;
    previewLength -= Math.max(1, text.length - maxChars);
  }
  if (text.length > maxChars) text = minimumEnvelope;
  return { text, truncated: true, originalChars };
}

export function toolSuccess(value: unknown, maxChars: number) {
  const response = boundedJson(value, maxChars);
  return {
    content: [{ type: 'text' as const, text: response.text }]
  };
}

export function toolFailure(error: unknown, maxChars: number) {
  const message = sanitizeLogText(error instanceof Error ? error.message : 'Tool operation failed.', 4_000);
  const response = boundedJson({ error: message }, maxChars);
  return {
    content: [{ type: 'text' as const, text: response.text }],
    isError: true
  };
}
