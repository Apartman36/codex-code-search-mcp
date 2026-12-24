'use strict';

const { FuzzedDataProvider } = require('@jazzer.js/core');
const {
  redactSecrets,
  sanitizeLogText,
  detectSecretKinds,
  detectHighConfidenceSecretKinds
} = require('./dist/security/redaction.js');
const {
  redactGitHistoryText,
  boundedRedactedGitText
} = require('./dist/git/redaction.js');
const {
  boundedJson,
  toolSuccess,
  toolFailure
} = require('./dist/mcp/response.js');

const FORBIDDEN_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u;
const FORBIDDEN_LOG_LINEBREAK_RE = /[\r\n\u2028\u2029]/u;

function assertInvariant(condition, message) {
  if (!condition) {
    throw new Error('Fuzz invariant violated: ' + message);
  }
}

function buildPayload(provider, depth, shared) {
  if (depth >= 4 || provider.remainingBytes <= 0) {
    return provider.consumeString(24);
  }
  const kind = provider.consumeIntegralInRange(0, 8);
  switch (kind) {
    case 0:
      return null;
    case 1:
      return provider.consumeBoolean();
    case 2:
      return provider.consumeIntegralInRange(-1_000_000, 1_000_000);
    case 3:
      return provider.consumeString(provider.consumeIntegralInRange(0, 128));
    case 4: {
      const len = provider.consumeIntegralInRange(0, 6);
      const arr = [];
      for (let i = 0; i < len && provider.remainingBytes > 0; i += 1) {
        arr.push(buildPayload(provider, depth + 1, shared));
      }
      return arr;
    }
    case 5: {
      const count = provider.consumeIntegralInRange(0, 6);
      const obj = {};
      for (let i = 0; i < count && provider.remainingBytes > 0; i += 1) {
        const key = provider.consumeString(12) || ('k' + String(i));
        if (key === '__proto__') continue;
        obj[key] = buildPayload(provider, depth + 1, shared);
      }
      return obj;
    }
    case 6:
      return shared;
    case 7:
      return BigInt(provider.consumeIntegralInRange(-10_000, 10_000));
    default: {
      const cyclic = { label: provider.consumeString(16) };
      cyclic.self = cyclic;
      return cyclic;
    }
  }
}

module.exports.fuzz = function fuzz(data) {
  const provider = new FuzzedDataProvider(data);
  const mode = provider.consumeIntegralInRange(0, 3);
  const rawInput = provider.consumeString(provider.consumeIntegralInRange(0, 512));

  // 1. Secret & control-character redaction invariants
  const tokenTail = provider
    .consumeString(16)
    .replace(/[^A-Za-z0-9]/g, '');
  const injectedSecret = 'fuzzsec_' + (tokenTail.length >= 8 ? tokenTail : '0123456789abcdef');
  const combinedInput = mode === 0 ? rawInput + ' ' + injectedSecret + ' ' + rawInput : rawInput;
  const redacted = redactSecrets(combinedInput, [injectedSecret]);

  assertInvariant(!FORBIDDEN_CONTROL_RE.test(redacted.text), 'control character survived redactSecrets');
  if (mode === 0) {
    assertInvariant(!redacted.text.includes(injectedSecret), 'configured secret survived redactSecrets');
    assertInvariant(redacted.findings.includes('configured-secret'), 'missing configured-secret finding');
  }

  // Exercise detection helpers on arbitrary input
  const kinds = detectSecretKinds(rawInput);
  const highConfidence = detectHighConfidenceSecretKinds(rawInput);
  assertInvariant(highConfidence.length <= kinds.length, 'high-confidence count exceeded total kinds');

  // 2. Log sanitization invariants
  const maxLogChars = provider.consumeIntegralInRange(0, 2048);
  const sanitizedLog = sanitizeLogText(rawInput, maxLogChars);
  assertInvariant(!FORBIDDEN_LOG_LINEBREAK_RE.test(sanitizedLog), 'linebreak survived sanitizeLogText');
  assertInvariant(!FORBIDDEN_CONTROL_RE.test(sanitizedLog), 'control character survived sanitizeLogText');
  assertInvariant(sanitizedLog.length <= maxLogChars + 1, 'sanitizeLogText exceeded maxLength');

  // 3. Git history redaction & bounding invariants
  const gitRedacted = redactGitHistoryText(rawInput);
  assertInvariant(!FORBIDDEN_CONTROL_RE.test(gitRedacted.text), 'control character survived redactGitHistoryText');
  const maxGitChars = provider.consumeIntegralInRange(1, 2048);
  const gitBounded = boundedRedactedGitText(rawInput, maxGitChars);
  assertInvariant(gitBounded.text.length <= maxGitChars, 'boundedRedactedGitText exceeded maxCharacters');

  // 4. MCP response bounding & valid JSON framing invariants
  const maxJsonChars = provider.consumeIntegralInRange(2, 4096);
  const sharedLeaf = { shared: provider.consumeString(20) };
  const payload = buildPayload(provider, 0, sharedLeaf);
  const bounded = boundedJson(payload, maxJsonChars);
  assertInvariant(bounded.text.length <= maxJsonChars, 'boundedJson exceeded maxChars');
  JSON.parse(bounded.text);

  const okEnvelope = toolSuccess(payload, maxJsonChars);
  assertInvariant(okEnvelope.content.length === 1, 'toolSuccess content count mismatch');
  assertInvariant(okEnvelope.content[0].text.length <= maxJsonChars, 'toolSuccess exceeded maxChars');
  JSON.parse(okEnvelope.content[0].text);

  const errEnvelope = toolFailure(new Error(rawInput), maxJsonChars);
  assertInvariant(errEnvelope.isError === true, 'toolFailure missing isError flag');
  assertInvariant(errEnvelope.content[0].text.length <= maxJsonChars, 'toolFailure exceeded maxChars');
  JSON.parse(errEnvelope.content[0].text);
};
