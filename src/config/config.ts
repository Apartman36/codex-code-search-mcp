import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import dotenv from 'dotenv';
import { z } from 'zod/v4';
import {
  DEFAULT_MAX_CHUNKS,
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_FILES,
  DEFAULT_MAX_RESPONSE_CHARS,
  DEFAULT_MAX_TOTAL_SOURCE_BYTES,
  DEFAULT_RESULT_LIMIT
} from '../constants.js';
import type { RerankMode } from '../types.js';
import { normalizeSecureProviderBaseUrl } from '../security/provider-url.js';

const nonEmptyOptionalString = z
  .string()
  .optional()
  .transform(value => {
    if (value === undefined) return undefined;
    const trimmed = value.trim();
    return trimmed.length === 0 ? undefined : trimmed;
  });

const booleanString = z
  .string()
  .optional()
  .refine(
    value => value === undefined || ['0', '1', 'false', 'true', 'no', 'yes', 'off', 'on'].includes(value.toLowerCase()),
    'Expected a boolean value (true/false, 1/0, yes/no, or on/off).'
  )
  .transform(value => (value === undefined ? undefined : ['1', 'true', 'yes', 'on'].includes(value.toLowerCase())));

const integerString = (fallback: number) =>
  z
    .string()
    .optional()
    .transform(value => (value === undefined ? fallback : Number(value)))
    .pipe(z.number().int().positive());

export interface AppConfig {
  dataDir: string;
  modelCacheDir: string;
  maxFileBytes: number;
  maxFiles: number;
  maxTotalSourceBytes: number;
  maxChunks: number;
  maxResponseChars: number;
  defaultResultLimit: number;
  logLevel: 'debug' | 'error' | 'info' | 'warn';
  openRouter: {
    apiKey: string;
    configured: boolean;
    baseUrl: string;
    embeddingModel: string;
    allowPaidFallback: false;
    rerankMode: RerankMode;
    rerankModel: string;
    sourceTransmissionDefault: 'allow' | 'deny';
  };
  localModel: {
    model: string;
    revision: string;
    dtype: 'q8';
  };
  gitHistoryRemoteEmbedding: boolean;
  watcherEnabled: boolean;
}

const environmentSchema = z.object({
  CODE_SEARCH_DATA_DIR: nonEmptyOptionalString,
  CODE_SEARCH_MODEL_CACHE_DIR: nonEmptyOptionalString,
  CODE_SEARCH_MAX_FILE_BYTES: integerString(DEFAULT_MAX_FILE_BYTES),
  CODE_SEARCH_MAX_FILES: integerString(DEFAULT_MAX_FILES),
  CODE_SEARCH_MAX_TOTAL_SOURCE_BYTES: integerString(DEFAULT_MAX_TOTAL_SOURCE_BYTES),
  CODE_SEARCH_MAX_CHUNKS: integerString(DEFAULT_MAX_CHUNKS),
  CODE_SEARCH_MAX_RESPONSE_CHARS: integerString(DEFAULT_MAX_RESPONSE_CHARS),
  CODE_SEARCH_DEFAULT_RESULT_LIMIT: integerString(DEFAULT_RESULT_LIMIT),
  CODE_SEARCH_LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  CODE_SEARCH_REMOTE_SOURCE_TRANSMISSION: z.enum(['allow', 'deny']).default('deny'),
  CODE_SEARCH_WATCHER_ENABLED: booleanString.default(true),
  OPENROUTER_API_KEY: nonEmptyOptionalString,
  openrouter_api_key: nonEmptyOptionalString,
  OPENROUTER_BASE_URL: nonEmptyOptionalString
    .transform(value => value ?? 'https://openrouter.ai/api/v1')
    .pipe(z.string().url()),
  OPENROUTER_EMBEDDING_MODEL: z.string().default('nvidia/nemotron-3-embed-1b:free'),
  OPENROUTER_ALLOW_PAID_FALLBACK: booleanString.default(false),
  OPENROUTER_RERANK_ENABLED: z.enum(['auto', 'off', 'on']).default('auto'),
  OPENROUTER_RERANK_MODEL: z.string().default('nvidia/llama-nemotron-rerank-vl-1b-v2:free'),
  LOCAL_EMBEDDING_MODEL: z.string().default('Xenova/all-MiniLM-L6-v2'),
  LOCAL_EMBEDDING_REVISION: z.string().default('751bff37182d3f1213fa05d7196b954e230abad9'),
  GIT_HISTORY_REMOTE_EMBEDDING: booleanString.default(false)
});

function defaultDataDir(): string {
  const localAppData = process.env.LOCALAPPDATA;
  return localAppData === undefined
    ? join(homedir(), '.codex-code-search-mcp')
    : join(localAppData, 'codex-code-search-mcp');
}

export function loadConfig(options?: { cwd?: string; env?: NodeJS.ProcessEnv; loadDotEnv?: boolean }): AppConfig {
  const cwd = options?.cwd ?? process.cwd();
  const sourceEnvironment = options?.env ?? process.env;
  if (options?.loadDotEnv !== false) {
    dotenv.config({ path: resolve(cwd, '.env'), processEnv: sourceEnvironment, quiet: true });
  }
  const parsed = environmentSchema.parse(sourceEnvironment);
  if (parsed.OPENROUTER_ALLOW_PAID_FALLBACK) {
    throw new Error('Paid OpenRouter fallback is not supported. Set OPENROUTER_ALLOW_PAID_FALLBACK=false.');
  }
  const apiKey = parsed.OPENROUTER_API_KEY ?? parsed.openrouter_api_key ?? '';
  const dataDir = resolve(parsed.CODE_SEARCH_DATA_DIR ?? defaultDataDir());
  return {
    dataDir,
    modelCacheDir: resolve(parsed.CODE_SEARCH_MODEL_CACHE_DIR ?? join(dataDir, 'models')),
    maxFileBytes: parsed.CODE_SEARCH_MAX_FILE_BYTES,
    maxFiles: parsed.CODE_SEARCH_MAX_FILES,
    maxTotalSourceBytes: parsed.CODE_SEARCH_MAX_TOTAL_SOURCE_BYTES,
    maxChunks: parsed.CODE_SEARCH_MAX_CHUNKS,
    maxResponseChars: parsed.CODE_SEARCH_MAX_RESPONSE_CHARS,
    defaultResultLimit: parsed.CODE_SEARCH_DEFAULT_RESULT_LIMIT,
    logLevel: parsed.CODE_SEARCH_LOG_LEVEL,
    openRouter: {
      apiKey,
      configured: apiKey.length > 0,
      baseUrl: normalizeSecureProviderBaseUrl(parsed.OPENROUTER_BASE_URL),
      embeddingModel: parsed.OPENROUTER_EMBEDDING_MODEL,
      allowPaidFallback: false,
      rerankMode: parsed.OPENROUTER_RERANK_ENABLED,
      rerankModel: parsed.OPENROUTER_RERANK_MODEL,
      sourceTransmissionDefault: parsed.CODE_SEARCH_REMOTE_SOURCE_TRANSMISSION
    },
    localModel: {
      model: parsed.LOCAL_EMBEDDING_MODEL,
      revision: parsed.LOCAL_EMBEDDING_REVISION,
      dtype: 'q8'
    },
    gitHistoryRemoteEmbedding: parsed.GIT_HISTORY_REMOTE_EMBEDDING ?? false,
    watcherEnabled: parsed.CODE_SEARCH_WATCHER_ENABLED ?? true
  };
}

export function redactedConfig(config: AppConfig): Record<string, unknown> {
  return {
    dataDir: config.dataDir,
    modelCacheDir: config.modelCacheDir,
    maxFileBytes: config.maxFileBytes,
    maxFiles: config.maxFiles,
    maxTotalSourceBytes: config.maxTotalSourceBytes,
    maxChunks: config.maxChunks,
    maxResponseChars: config.maxResponseChars,
    defaultResultLimit: config.defaultResultLimit,
    logLevel: config.logLevel,
    openRouter: {
      configured: config.openRouter.configured,
      baseUrl: config.openRouter.baseUrl,
      embeddingModel: config.openRouter.embeddingModel,
      allowPaidFallback: false,
      rerankMode: config.openRouter.rerankMode,
      rerankModel: config.openRouter.rerankModel,
      sourceTransmissionDefault: config.openRouter.sourceTransmissionDefault
    },
    localModel: config.localModel,
    gitHistoryRemoteEmbedding: config.gitHistoryRemoteEmbedding,
    watcherEnabled: config.watcherEnabled
  };
}
