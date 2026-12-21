import { loadConfig } from '../src/config/config.js';
import { OpenRouterEmbeddingProvider } from '../src/embeddings/openrouter-embedding-provider.js';

const config = loadConfig();
if (!config.openRouter.configured) {
  console.error('OpenRouter smoke skipped: credentials are not configured.');
  process.exitCode = 0;
} else {
  try {
    const provider = new OpenRouterEmbeddingProvider(config.openRouter, { allowSourceTransmission: true });
    const started = performance.now();
    const vector = await provider.embedQuery('synthetic public code-search smoke test');
    const elapsed = performance.now() - started;
    console.error(`OpenRouter smoke passed: model=${provider.model} dimension=${vector.length} latency=${elapsed.toFixed(1)}ms.`);
    console.error('Only harmless synthetic input was transmitted; credentials and vector values were not logged.');
  } catch (error) {
    const message = error instanceof Error ? error.message : 'provider request failed';
    console.error(`OpenRouter smoke failed safely: ${message}`);
    console.error('No repository source, credentials, response vectors, or provider response body were logged.');
    process.exitCode = 1;
  }
}
