import { loadConfig } from '../src/config/config.js';
import { MiniLmEmbeddingProvider } from '../src/embeddings/minilm-embedding-provider.js';
import { verifyLocalModelBundle } from '../src/embeddings/local-model-manifest.js';

const config = loadConfig();
const verification = await verifyLocalModelBundle(config.modelCacheDir);
if (!verification.valid) {
  const missing = verification.artifacts.filter(artifact => !artifact.valid).map(artifact => artifact.path);
  throw new Error(`Local model verification failed for ${missing.join(', ')}. Run npm run model:download.`);
}

const provider = new MiniLmEmbeddingProvider(config);
const coldStarted = performance.now();
const first = await provider.embedQuery('synthetic offline code search sample');
const coldMs = performance.now() - coldStarted;
const warmStarted = performance.now();
const second = await provider.embedDocuments(['function refreshSession() { return true; }']);
const warmMs = performance.now() - warmStarted;
if (first.length !== 384 || second[0]?.length !== 384) throw new Error('Unexpected local embedding dimension.');
console.error(`Local MiniLM offline smoke passed: dimension=384 artifacts=${verification.artifacts.length} bytes=${verification.totalBytes}.`);
console.error(`Latency: cold=${coldMs.toFixed(1)}ms warm=${warmMs.toFixed(1)}ms; vectors and inputs were not logged.`);
