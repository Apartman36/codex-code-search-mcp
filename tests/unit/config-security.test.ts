import { mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig, redactedConfig } from '../../src/config/config.js';
import { createLogger } from '../../src/logging/logger.js';
import {
  assertInsideRoot,
  canonicalDirectory,
  codebaseId,
  pathKey,
  relativePathKey,
  resolveExistingInsideRoot,
  safeCodebaseName
} from '../../src/security/paths.js';
import { detectSecretKinds, redactSecrets, sanitizeLogText } from '../../src/security/redaction.js';
import { writeFileAtomic } from '../../src/utils/atomic-file.js';

const temporaryDirectories: string[] = [];

async function temporaryDirectory(prefix: string): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.push(value);
  return value;
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

describe('configuration', () => {
  it('uses local-first, paid-fallback-denying defaults without loading dotenv', async () => {
    const root = await temporaryDirectory('code-search-config-');
    const dataDir = join(root, 'data');
    const config = loadConfig({
      cwd: root,
      loadDotEnv: false,
      env: {
        CODE_SEARCH_DATA_DIR: dataDir,
        CODE_SEARCH_MODEL_CACHE_DIR: join(root, 'model-cache')
      }
    });

    expect(config.dataDir).toBe(resolve(dataDir));
    expect(config.modelCacheDir).toBe(resolve(root, 'model-cache'));
    expect(config.maxFileBytes).toBe(1_048_576);
    expect(config.maxFiles).toBe(50_000);
    expect(config.maxTotalSourceBytes).toBe(134_217_728);
    expect(config.maxChunks).toBe(20_000);
    expect(config.maxResponseChars).toBe(80_000);
    expect(config.defaultResultLimit).toBe(8);
    expect(config.watcherEnabled).toBe(true);
    expect(config.gitHistoryRemoteEmbedding).toBe(false);
    expect(config.openRouter).toMatchObject({
      configured: false,
      embeddingModel: 'nvidia/nemotron-3-embed-1b:free',
      rerankMode: 'auto',
      allowPaidFallback: false,
      sourceTransmissionDefault: 'deny'
    });
    expect(config.localModel).toMatchObject({
      model: 'Xenova/all-MiniLM-L6-v2',
      dtype: 'q8'
    });
  });

  it('accepts the legacy lowercase alias while preferring the uppercase key', async () => {
    const root = await temporaryDirectory('code-search-alias-');
    const common = {
      CODE_SEARCH_DATA_DIR: join(root, 'data'),
      CODE_SEARCH_MODEL_CACHE_DIR: join(root, 'models')
    };
    const legacy = loadConfig({
      cwd: root,
      loadDotEnv: false,
      env: { ...common, openrouter_api_key: 'TEST_ONLY_LEGACY_VALUE_0123456789' }
    });
    const preferred = loadConfig({
      cwd: root,
      loadDotEnv: false,
      env: {
        ...common,
        OPENROUTER_API_KEY: 'TEST_ONLY_UPPER_VALUE_0123456789',
        openrouter_api_key: 'TEST_ONLY_LOWER_VALUE_0123456789'
      }
    });

    expect(legacy.openRouter.configured).toBe(true);
    expect(legacy.openRouter.apiKey).toContain('LEGACY');
    expect(preferred.openRouter.apiKey).toContain('UPPER');
    expect(preferred.openRouter.apiKey).not.toContain('LOWER');
  });

  it('parses explicit booleans and numeric limits', async () => {
    const root = await temporaryDirectory('code-search-values-');
    const config = loadConfig({
      cwd: root,
      loadDotEnv: false,
      env: {
        CODE_SEARCH_DATA_DIR: join(root, 'data'),
        CODE_SEARCH_MODEL_CACHE_DIR: join(root, 'models'),
        CODE_SEARCH_MAX_FILE_BYTES: '1234',
        CODE_SEARCH_MAX_FILES: '2345',
        CODE_SEARCH_MAX_TOTAL_SOURCE_BYTES: '3456',
        CODE_SEARCH_MAX_CHUNKS: '4567',
        CODE_SEARCH_MAX_RESPONSE_CHARS: '4321',
        CODE_SEARCH_DEFAULT_RESULT_LIMIT: '12',
        CODE_SEARCH_WATCHER_ENABLED: 'off',
        GIT_HISTORY_REMOTE_EMBEDDING: 'yes',
        CODE_SEARCH_REMOTE_SOURCE_TRANSMISSION: 'allow'
      }
    });

    expect(config.maxFileBytes).toBe(1234);
    expect(config.maxFiles).toBe(2345);
    expect(config.maxTotalSourceBytes).toBe(3456);
    expect(config.maxChunks).toBe(4567);
    expect(config.maxResponseChars).toBe(4321);
    expect(config.defaultResultLimit).toBe(12);
    expect(config.watcherEnabled).toBe(false);
    expect(config.gitHistoryRemoteEmbedding).toBe(true);
    expect(config.openRouter.sourceTransmissionDefault).toBe('allow');
  });

  it('rejects every attempt to enable paid OpenRouter fallback', async () => {
    const root = await temporaryDirectory('code-search-paid-');
    expect(() =>
      loadConfig({
        cwd: root,
        loadDotEnv: false,
        env: {
          CODE_SEARCH_DATA_DIR: join(root, 'data'),
          CODE_SEARCH_MODEL_CACHE_DIR: join(root, 'models'),
          OPENROUTER_ALLOW_PAID_FALLBACK: 'true'
        }
      })
    ).toThrow(/Paid OpenRouter fallback is not supported/u);
  });

  it('requires a credential-free HTTPS OpenRouter base URL without query or fragment data', async () => {
    const root = await temporaryDirectory('code-search-provider-url-');
    const common = {
      CODE_SEARCH_DATA_DIR: join(root, 'data'),
      CODE_SEARCH_MODEL_CACHE_DIR: join(root, 'models')
    };
    for (const value of [
      'http://openrouter.example/api/v1',
      'https://' + 'user:password@openrouter.example/api/v1',
      'https://openrouter.example/api/v1?token=value',
      'https://openrouter.example/api/v1#fragment'
    ]) {
      expect(() => loadConfig({
        cwd: root,
        loadDotEnv: false,
        env: { ...common, OPENROUTER_BASE_URL: value }
      })).toThrow(/OpenRouter base URL/iu);
    }
  });

  it('redacts complete key blocks, authorization values, configured secrets, and unsafe controls', () => {
    const privateKey = [
      '-----BEGIN ' + 'PRIVATE KEY-----',
      'TEST_ONLY_BODY',
      '-----END ' + 'PRIVATE KEY-----'
    ].join('\n');
    const authorization = ['authorization:', 'Bearer', ['token-', 'x'.repeat(24)].join('')].join(' ');
    const configured = ['configured-', 'z'.repeat(24)].join('');
    const result = redactSecrets([privateKey, authorization, configured + '\u202e'].join('\n'), [configured]);

    expect(result.text).not.toContain('TEST_ONLY_BODY');
    expect(result.text).not.toContain(authorization);
    expect(result.text).not.toContain(configured);
    expect(result.text).not.toContain('\u202e');
    expect(result.findings).toEqual([
      'authorization-header',
      'configured-secret',
      'control-character',
      'private-key-block'
    ]);
  });


  it('never includes the API key in redacted configuration output', async () => {
    const root = await temporaryDirectory('code-search-redacted-');
    const secret = 'TEST_ONLY_SECRET_VALUE_0123456789';
    const config = loadConfig({
      cwd: root,
      loadDotEnv: false,
      env: {
        CODE_SEARCH_DATA_DIR: join(root, 'data'),
        CODE_SEARCH_MODEL_CACHE_DIR: join(root, 'models'),
        OPENROUTER_API_KEY: secret
      }
    });
    const serialized = JSON.stringify(redactedConfig(config));

    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain('apiKey');
    expect(redactedConfig(config)).toMatchObject({ openRouter: { configured: true, allowPaidFallback: false } });
  });

  it('treats blank .env template variables as unset instead of resolving dataDir to cwd', async () => {
    const root = await temporaryDirectory('code-search-blank-env-');
    const legacyKey = 'TEST_ONLY_LEGACY_FALLBACK_0123456789';
    const config = loadConfig({
      cwd: root,
      loadDotEnv: false,
      env: {
        CODE_SEARCH_DATA_DIR: '',
        CODE_SEARCH_MODEL_CACHE_DIR: '   ',
        OPENROUTER_API_KEY: '',
        openrouter_api_key: legacyKey,
        OPENROUTER_BASE_URL: ''
      }
    });

    expect(config.dataDir).not.toBe(resolve(''));
    expect(config.modelCacheDir).toBe(resolve(join(config.dataDir, 'models')));
    expect(config.openRouter.apiKey).toBe(legacyKey);
    expect(config.openRouter.baseUrl).toBe('https://openrouter.ai/api/v1');
  });
});

describe('secret redaction', () => {
  it('redacts supported credential forms and reports deterministic finding kinds', () => {
    const openRouterLike = `sk-or-v1-${'A'.repeat(24)}`;
    const jwtLike = `eyJ${'a'.repeat(10)}.${'b'.repeat(10)}.${'c'.repeat(10)}`;
    const input = `token ${openRouterLike}\npassword="unit-test-password"\n${jwtLike}`;
    const result = redactSecrets(input);

    expect(result.text).not.toContain(openRouterLike);
    expect(result.text).not.toContain('unit-test-password');
    expect(result.text).not.toContain(jwtLike);
    expect(result.findings).toEqual(['credential-assignment', 'jwt', 'openrouter-key']);
    expect(detectSecretKinds(input)).toEqual(result.findings);
  });

  it('redacts expanded GitHub token prefixes, database credential URLs, and truncated key headers', () => {
    const oauthToken = ['gho_', 'B'.repeat(24)].join('');
    const serverToken = ['ghs_', 'C'.repeat(24)].join('');
    const dbUrl = ['postgres', '://admin:supersecret@db.internal:5432/app'].join('');
    const redisUrl = ['rediss', '://default:cachepass@cache.internal:6379'].join('');
    const encryptedHeader = '-----BEGIN ' + 'ENCRYPTED PRIVATE KEY-----';
    const pgpHeader = '-----BEGIN ' + 'PGP PRIVATE KEY BLOCK-----';
    const result = redactSecrets([oauthToken, serverToken, dbUrl, redisUrl, encryptedHeader, pgpHeader].join('\n'));

    expect(result.text).not.toContain(oauthToken);
    expect(result.text).not.toContain(serverToken);
    expect(result.text).not.toContain('supersecret');
    expect(result.text).not.toContain('cachepass');
    expect(result.text).not.toContain(encryptedHeader);
    expect(result.text).not.toContain(pgpHeader);
    expect(result.findings).toEqual(['credential-url', 'github-token', 'private-key']);
  });

  it('redacts longer overlapping configured secrets before shorter substrings', () => {
    const shortSecret = 'shared-secret-value';
    const longSecret = `${shortSecret}-extended-tail`;
    const result = redactSecrets(`value=${longSecret}`, [shortSecret, longSecret]);

    expect(result.text).toBe('value=<redacted:configured-secret>');
    expect(result.text).not.toContain('extended-tail');
  });

  it('sanitizes log-forging newlines, redacts first, and enforces a bound', () => {
    const openRouterLike = `sk-or-v1-${'Z'.repeat(24)}`;
    const result = sanitizeLogText(`first\r\nsecond ${openRouterLike} trailing`, 45);

    expect(result).not.toMatch(/[\r\n]/u);
    expect(result).not.toContain(openRouterLike);
    expect(result.length).toBeLessThanOrEqual(46);
    expect(result.endsWith('…')).toBe(true);
  });
});

describe('logger and atomic file safety', () => {
  it('handles circular or BigInt log fields without throwing and protects envelope metadata', () => {
    const writes: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation(chunk => {
      writes.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    });
    try {
      const logger = createLogger('info');
      const cyclic: Record<string, unknown> = { label: 'loop' };
      cyclic.self = cyclic;
      logger.info('structured log check', {
        cyclic,
        count: 42n,
        apiKey: 'never-show-this',
        level: 'forged',
        message: 'forged'
      });
    } finally {
      spy.mockRestore();
    }
    expect(writes).toHaveLength(1);
    const parsed = JSON.parse(writes[0] ?? '{}') as Record<string, unknown>;
    expect(parsed.level).toBe('info');
    expect(parsed.message).toBe('structured log check');
    expect(parsed.apiKey).toBe('<redacted-field>');
    expect(parsed.count).toBe('42');
  });

  it('removes temporary files when atomic rename fails', async () => {
    const root = await temporaryDirectory('code-search-atomic-');
    const blockingDirectory = join(root, 'target-is-dir');
    await mkdir(blockingDirectory, { recursive: true });
    await writeFile(join(blockingDirectory, 'keep.txt'), 'occupied', 'utf8');

    await expect(writeFileAtomic(blockingDirectory, 'new-content')).rejects.toThrow();
    const entries = await readdir(root);
    expect(entries).toEqual(['target-is-dir']);
  });
});

describe('path security and normalization', () => {
  it('normalizes Unicode, separators, and leading relative markers deterministically', () => {
    expect(relativePathKey('./cafe\u0301\\module.ts')).toBe(relativePathKey('café/module.ts'));
    expect(pathKey('.')).toBe(pathKey(resolve('.')));
    if (process.platform === 'win32') {
      expect(relativePathKey('SRC/Auth.TS')).toBe('src/auth.ts');
    }
  });

  it('accepts root descendants and rejects traversal and prefix-collision siblings', async () => {
    const root = await temporaryDirectory('code-search-root-');
    const child = join(root, 'src', 'file.ts');
    const sibling = `${root}-sibling`;
    await mkdir(dirname(child), { recursive: true });
    await writeFile(child, 'export {};', 'utf8');
    await mkdir(sibling, { recursive: true });
    temporaryDirectories.push(sibling);

    expect(() => assertInsideRoot(root, root)).not.toThrow();
    expect(() => assertInsideRoot(root, child)).not.toThrow();
    expect(() => assertInsideRoot(root, sibling)).toThrow(/outside the indexed codebase root/u);
    expect(() => assertInsideRoot(root, join(root, '..', 'escape.ts'))).toThrow(/outside/u);
    await expect(resolveExistingInsideRoot(root, 'src/file.ts')).resolves.toBe(await realpath(child));
    await expect(resolveExistingInsideRoot(root, '../escape.ts')).rejects.toThrow(/outside/u);
  });

  it('rejects a symlink that resolves outside the root when symlink creation is available', async context => {
    const root = await temporaryDirectory('code-search-link-root-');
    const outside = await temporaryDirectory('code-search-link-outside-');
    const link = join(root, 'link');
    try {
      await symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (error) {
      if (['EPERM', 'EACCES', 'ENOSYS'].includes((error as NodeJS.ErrnoException).code ?? '')) {
        context.skip();
        return;
      }
      throw error;
    }

    await expect(resolveExistingInsideRoot(root, 'link')).rejects.toThrow(/outside/u);
  });

  it('validates canonical directories and filesystem-safe codebase names', async () => {
    const root = await temporaryDirectory('code-search-canonical-');
    const file = join(root, 'file.txt');
    await writeFile(file, 'text', 'utf8');

    await expect(canonicalDirectory(root)).resolves.toBeTruthy();
    await expect(canonicalDirectory(file)).rejects.toThrow(/not a directory/u);
    expect(safeCodebaseName('  résumé / service  ')).toBe('résumé-service');
    expect(() => safeCodebaseName('..')).toThrow(/letter or number/u);
    expect(codebaseId('Service', root)).toMatch(/^Service-[a-f0-9]{12}$/u);
    expect(codebaseId('Service', root)).toBe(codebaseId('Service', root));
  });

  it.skipIf(process.platform !== 'win32')('refuses UNC and device roots before filesystem access', async () => {
    await expect(canonicalDirectory('\\\\example.invalid\\private-share')).rejects.toThrow(/UNC.*refused/iu);
    await expect(canonicalDirectory('\\\\.\\C:\\')).rejects.toThrow(/device paths are refused/iu);
    await expect(canonicalDirectory('\\\\?\\UNC\\example.invalid\\share')).rejects.toThrow(/device paths are refused/iu);
  });
});
