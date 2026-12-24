import type { FeatureExtractionPipeline } from '@huggingface/transformers';
import type { AppConfig } from '../config/config.js';
import type { EmbeddingFingerprint } from '../types.js';
import { createEmbeddingFingerprint } from './embedding-fingerprint.js';
import {
  validateEmbeddingBatch,
  type EmbeddingProvider,
  type EmbeddingProviderHealth,
  type EmbeddingRequestOptions
} from './embedding-provider.js';
import {
  LOCAL_MODEL_DIMENSION,
  LOCAL_MODEL_ID,
  LOCAL_MODEL_REVISION,
  verifyLocalModelBundle
} from './local-model-manifest.js';
import { runLocalInferenceTask } from '../utils/concurrency.js';

interface MiniLmOptions {
  batchSize?: number;
}

let activeModelRoot: string | null = null;
let sharedPipeline: Promise<FeatureExtractionPipeline> | null = null;

function tensorRows(value: unknown, expectedCount: number): number[][] {
  if (!Array.isArray(value)) throw new Error('MiniLM returned an invalid tensor.');
  const rows = expectedCount === 1 && value.every(item => typeof item === 'number') ? [value] : value;
  if (!rows.every(row => Array.isArray(row) && row.every(item => typeof item === 'number'))) {
    throw new Error('MiniLM returned a non-numeric tensor.');
  }
  return rows;
}

export class MiniLmEmbeddingProvider implements EmbeddingProvider {
  readonly name = 'local' as const;
  readonly model = LOCAL_MODEL_ID;
  readonly #modelRoot: string;
  readonly #revision: string;
  readonly #batchSize: number;
  #pipeline: Promise<FeatureExtractionPipeline> | null = null;

  constructor(config: Pick<AppConfig, 'modelCacheDir' | 'localModel'>, options: MiniLmOptions = {}) {
    if (config.localModel.model !== LOCAL_MODEL_ID || config.localModel.revision !== LOCAL_MODEL_REVISION) {
      throw new Error('This build only accepts the integrity-pinned local MiniLM model and revision.');
    }
    this.#modelRoot = config.modelCacheDir;
    this.#revision = config.localModel.revision;
    this.#batchSize = options.batchSize ?? 8;
  }

  async embedDocuments(texts: readonly string[], options: EmbeddingRequestOptions = {}): Promise<number[][]> {
    return this.#embed(texts, options);
  }

  async embedQuery(text: string, options: EmbeddingRequestOptions = {}): Promise<number[]> {
    const vectors = await this.#embed([text], options);
    const vector = vectors[0];
    if (vector === undefined) throw new Error('MiniLM returned no query vector.');
    return vector;
  }

  async fingerprint(): Promise<EmbeddingFingerprint> {
    return createEmbeddingFingerprint({
      provider: 'local',
      model: this.model,
      revision: this.#revision,
      dimension: LOCAL_MODEL_DIMENSION,
      dtype: 'q8-float32-output',
      normalized: true,
      queryPrefix: '',
      documentPrefix: ''
    });
  }

  async healthCheck(options: { signal?: AbortSignal } = {}): Promise<EmbeddingProviderHealth> {
    options.signal?.throwIfAborted();
    const verification = await verifyLocalModelBundle(this.#modelRoot);
    if (!verification.valid) {
      return {
        available: false,
        configured: false,
        provider: this.name,
        model: this.model,
        dimension: LOCAL_MODEL_DIMENSION,
        latencyMs: null,
        diagnostic: 'local bundle missing or failed integrity verification; run npm run model:download'
      };
    }
    const started = performance.now();
    try {
      await this.embedQuery(
        'synthetic local health check',
        options.signal === undefined ? {} : { signal: options.signal }
      );
      return {
        available: true,
        configured: true,
        provider: this.name,
        model: this.model,
        dimension: LOCAL_MODEL_DIMENSION,
        latencyMs: performance.now() - started,
        diagnostic: 'integrity-pinned q8 bundle loaded fully offline on CPU'
      };
    } catch (error) {
      return {
        available: false,
        configured: true,
        provider: this.name,
        model: this.model,
        dimension: LOCAL_MODEL_DIMENSION,
        latencyMs: performance.now() - started,
        diagnostic: error instanceof Error ? error.message : 'local inference failed'
      };
    }
  }

  async #load(): Promise<FeatureExtractionPipeline> {
    const verification = await verifyLocalModelBundle(this.#modelRoot);
    if (!verification.valid) throw new Error('Local MiniLM bundle is unavailable or corrupt. Run npm run model:download.');
    if (activeModelRoot !== null && activeModelRoot !== this.#modelRoot) {
      throw new Error('Transformers.js local model root cannot be changed after a pipeline has loaded.');
    }
    activeModelRoot = this.#modelRoot;
    sharedPipeline ??= (async () => {
      const { env, pipeline } = await import('@huggingface/transformers');
      env.localModelPath = this.#modelRoot;
      env.allowLocalModels = true;
      env.allowRemoteModels = false;
      return pipeline('feature-extraction', this.model, {
        device: 'cpu',
        dtype: 'q8',
        local_files_only: true
      });
    })();
    try {
      return await sharedPipeline;
    } catch (error) {
      sharedPipeline = null;
      activeModelRoot = null;
      throw error;
    }
  }

  async #embed(texts: readonly string[], options: EmbeddingRequestOptions): Promise<number[][]> {
    if (texts.length === 0) return [];
    this.#pipeline ??= this.#load();
    let extractor: FeatureExtractionPipeline;
    try {
      extractor = await this.#pipeline;
    } catch (error) {
      this.#pipeline = null;
      throw error;
    }
    const vectors: number[][] = [];
    for (let offset = 0; offset < texts.length; offset += this.#batchSize) {
      options.signal?.throwIfAborted();
      const batch = texts.slice(offset, offset + this.#batchSize);
      const output = await runLocalInferenceTask(options.signal, async () =>
        extractor([...batch], { pooling: 'mean', normalize: true })
      );
      if (output.type !== 'float32' || output.dims.at(-1) !== LOCAL_MODEL_DIMENSION) {
        throw new Error('MiniLM output violated its float32/384-dimensional contract.');
      }
      const rows = tensorRows(output.tolist(), batch.length);
      validateEmbeddingBatch(rows, batch.length);
      vectors.push(...rows);
      options.onProgress?.({ completed: vectors.length, total: texts.length });
    }
    return vectors;
  }
}
