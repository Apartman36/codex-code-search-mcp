const SECRET_PATTERNS: ReadonlyArray<{ name: string; expression: RegExp }> = [
  {
    name: 'private-key-block',
    expression:
      /-----BEGIN (?:(?:RSA|DSA|EC|OPENSSH|ENCRYPTED) )?PRIVATE KEY-----[\s\S]*?-----END (?:(?:RSA|DSA|EC|OPENSSH|ENCRYPTED) )?PRIVATE KEY-----/giu
  },
  {
    name: 'pgp-private-key-block',
    expression: /-----BEGIN PGP (?:PRIVATE) KEY BLOCK-----[\s\S]*?-----END PGP (?:PRIVATE) KEY BLOCK-----/giu
  },
  { name: 'openrouter-key', expression: /sk-or-v1-[A-Za-z0-9_-]{16,}/giu },
  { name: 'generic-secret-key', expression: /\bsk-(?!or-v1-)[A-Za-z0-9_-]{20,}\b/gu },
  { name: 'npm-token', expression: /\bnpm_[A-Za-z0-9]{20,}\b/gu },
  { name: 'slack-token', expression: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/gu },
  { name: 'google-api-key', expression: /\bAIza[0-9A-Za-z_-]{24,}\b/gu },
  {
    name: 'private-key',
    expression: /-----BEGIN (?:(?:RSA|DSA|EC|OPENSSH|ENCRYPTED) )?PRIVATE KEY-----|-----BEGIN PGP (?:PRIVATE) KEY BLOCK-----/giu
  },
  { name: 'aws-access-key', expression: /\bAKIA[0-9A-Z]{16}\b/gu },
  { name: 'github-token', expression: /\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{20,}\b/gu },
  { name: 'jwt', expression: /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/gu },
  {
    name: 'authorization-header',
    expression: /\b(?:authorization|proxy-authorization)\s*:\s*(?:bearer|basic)\s+[^\s]+/giu
  },
  {
    name: 'credential-url',
    expression: /\b[a-z][a-z0-9+.-]{1,15}:\/\/[^\s/:@]+:[^\s/@]+@/giu
  },
  {
    name: 'connection-string-password',
    expression: /\b(?:password|pwd)\s*=\s*(?!['"])[^;\s]{4,}/giu
  },
  {
    name: 'account-key-assignment',
    expression: /\baccountkey\s*=\s*[^;\s]{12,}/giu
  },
  {
    name: 'credential-assignment',
    expression: /\b(?:api[_-]?key|access[_-]?token|client[_-]?secret|password)\s*[:=]\s*['"]?[^\s'";,]{8,}/giu
  }
];


function configuredSecretValues(): string[] {
  return [...new Set([
    process.env.OPENROUTER_API_KEY,
    process.env.openrouter_api_key
  ].filter((value): value is string => value !== undefined && value.length >= 8))];
}
export interface RedactionResult {

  text: string;
  findings: string[];
}

export function redactSecrets(
  input: string,
  knownSecretValues: readonly string[] = configuredSecretValues()
): RedactionResult {
  const findings = new Set<string>();
  let containedControlCharacters = false;
  let text = [...input].map(character => {
    const codePoint = character.codePointAt(0) ?? 0;
    const unsafe = codePoint <= 8 || codePoint === 11 || codePoint === 12
      || (codePoint >= 14 && codePoint <= 31) || codePoint === 127
      || (codePoint >= 0x202a && codePoint <= 0x202e)
      || (codePoint >= 0x2066 && codePoint <= 0x2069);
    if (!unsafe) return character;
    containedControlCharacters = true;
    return '<redacted:control-character>';
  }).join('');
  if (containedControlCharacters) findings.add('control-character');
  const sortedSecrets = [...new Set(knownSecretValues)]
    .filter(value => value.length >= 8)
    .sort((left, right) => right.length - left.length);
  for (const secret of sortedSecrets) {
    if (!text.includes(secret)) continue;
    text = text.replaceAll(secret, '<redacted:configured-secret>');
    findings.add('configured-secret');
  }
  for (const pattern of SECRET_PATTERNS) {
    pattern.expression.lastIndex = 0;
    text = text.replace(pattern.expression, () => {
      findings.add(pattern.name);
      return `<redacted:${pattern.name}>`;
    });
  }
  return { text, findings: [...findings].sort() };
}

export function sanitizeLogText(input: string, maxLength = 2_000): string {
  const singleLine = input.replace(/[\r\n\u2028\u2029]+/gu, ' ');
  const redacted = redactSecrets(singleLine).text;
  return redacted.length <= maxLength ? redacted : `${redacted.slice(0, maxLength)}…`;
}

export function detectSecretKinds(input: string): string[] {
  return redactSecrets(input).findings;
}

export function detectHighConfidenceSecretKinds(input: string): string[] {
  return detectSecretKinds(input).filter(kind => kind !== 'credential-assignment');
}
