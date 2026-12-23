import { redactSecrets } from '../security/redaction.js';

const HISTORY_ONLY_PATTERNS: ReadonlyArray<{ name: string; expression: RegExp }> = [
  {
    name: 'generic-secret-key',
    expression: /\bsk-(?!or-v1-)[A-Za-z0-9_-]{20,}\b/gu
  },
  {
    name: 'npm-token',
    expression: /\bnpm_[A-Za-z0-9]{20,}\b/gu
  },
  {
    name: 'slack-token',
    expression: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/gu
  },
  {
    name: 'google-api-key',
    expression: /\bAIza[0-9A-Za-z_-]{24,}\b/gu
  },
  {
    name: 'authorization-header',
    expression: /\b(?:authorization|proxy-authorization)\s*:\s*(?:bearer|basic)\s+[^\s]+/giu
  },
  {
    name: 'credential-url',
    expression: /\b[a-z][a-z0-9+.-]{1,15}:\/\/[^\s/:@]+:[^\s/@]+@/giu
  },
  {
    name: 'private-key-block',
    expression:
      /-----BEGIN (?:(?:RSA|DSA|EC|OPENSSH|ENCRYPTED) )?PRIVATE KEY-----[\s\S]*?-----END (?:(?:RSA|DSA|EC|OPENSSH|ENCRYPTED) )?PRIVATE KEY-----/giu
  },
  {
    name: 'connection-string-password',
    expression: /\b(?:password|pwd)\s*=\s*[^;\s]{4,}/giu
  },
  {
    name: 'account-key-assignment',
    expression: /\baccountkey\s*=\s*[^;\s]{12,}/giu
  }
];

export interface GitRedactionResult {
  text: string;
  findings: string[];
}

/** Apply shared detectors plus conservative patterns useful for deleted text. */
export function redactGitHistoryText(input: string): GitRedactionResult {
  let containedControlCharacters = false;
  const controlled = [...input].map(character => {
    const codePoint = character.codePointAt(0) ?? 0;
    const unsafe = codePoint <= 8 || codePoint === 11 || codePoint === 12
      || (codePoint >= 14 && codePoint <= 31) || codePoint === 127
      || (codePoint >= 0x202a && codePoint <= 0x202e)
      || (codePoint >= 0x2066 && codePoint <= 0x2069);
    if (!unsafe) return character;
    containedControlCharacters = true;
    return '<redacted:control-character>';
  }).join('');
  const findings = new Set<string>();
  if (containedControlCharacters) findings.add('control-character');
  let text = controlled;
  for (const pattern of HISTORY_ONLY_PATTERNS) {
    pattern.expression.lastIndex = 0;
    text = text.replace(pattern.expression, () => {
      findings.add(pattern.name);
      return `<redacted:${pattern.name}>`;
    });
  }
  const shared = redactSecrets(text);
  text = shared.text;
  for (const finding of shared.findings) findings.add(finding);
  return { text, findings: [...findings].sort() };
}

export function boundedRedactedGitText(input: string, maxCharacters: number): GitRedactionResult {
  const result = redactGitHistoryText(input);
  if (result.text.length <= maxCharacters) return result;
  return {
    text: `${result.text.slice(0, Math.max(0, maxCharacters - 1))}…`,
    findings: result.findings
  };
}
