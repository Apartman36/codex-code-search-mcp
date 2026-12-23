import { describe, expect, it } from 'vitest';
import { boundedJson, toolFailure, toolSuccess } from '../../src/mcp/response.js';

describe('MCP bounded JSON responses', () => {
  it('serializes shared non-circular object references without false circular markers', () => {
    const shared = { provider: 'local', dimension: 384 };
    const payload = { primary: shared, fallback: shared, list: [shared, shared] };

    const response = boundedJson(payload, 10_000);
    expect(response.truncated).toBe(false);
    expect(response.text).not.toContain('<circular>');
    expect(JSON.parse(response.text) as unknown).toEqual(payload);
  });

  it('replaces true cyclic references with <circular>', () => {
    const cyclic: Record<string, unknown> = { name: 'root' };
    cyclic.self = cyclic;

    const response = boundedJson(cyclic, 10_000);
    expect(response.truncated).toBe(true);
    expect(response.text).toContain('<circular>');
    expect(() => JSON.parse(response.text) as unknown).not.toThrow();
  });

  it('enforces maxChars even when escaped characters expand the preview', () => {
    const quoteHeavy = { text: '"\\'.repeat(400) };
    for (const budget of [50, 200, 290, 300, 320, 360]) {
      const response = boundedJson(quoteHeavy, budget);
      expect(response.truncated).toBe(true);
      expect(response.text.length).toBeLessThanOrEqual(budget);
      expect(() => JSON.parse(response.text) as unknown).not.toThrow();
    }
  });

  it('returns redacted JSON error envelopes and bounded success responses', () => {
    const secret = ['sk-or-v1-', 'S'.repeat(24)].join('');
    const failure = toolFailure(new Error(`failed with ${secret}`), 500);
    expect(failure.isError).toBe(true);
    expect(failure.content[0]?.text).not.toContain(secret);
    expect(failure.content[0]?.text).toContain('<redacted:openrouter-key>');

    const success = toolSuccess({ ok: true, count: 2 }, 500);
    expect(JSON.parse(success.content[0]?.text ?? '{}') as unknown).toEqual({ ok: true, count: 2 });
  });
});
