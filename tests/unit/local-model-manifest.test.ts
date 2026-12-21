import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AppConfig } from '../../src/config/config.js';
import {
  LOCAL_MODEL_ARTIFACTS,
  LOCAL_MODEL_DIMENSION,
  LOCAL_MODEL_ID,
  LOCAL_MODEL_REVISION,
  LOCAL_MODEL_TOTAL_BYTES,
  localModelArtifactPath,
  localModelArtifactUrl,
  localModelDirectory,
  sha256File,
  verifyLocalModelBundle
} from '../../src/embeddings/local-model-manifest.js';
import { MiniLmEmbeddingProvider } from '../../src/embeddings/minilm-embedding-provider.js';

const temporaryDirectories: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), 'code-search-model-'));
  temporaryDirectories.push(value);
  return value;
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

function localConfig(modelCacheDir: string): Pick<AppConfig, 'modelCacheDir' | 'localModel'> {
  return {
    modelCacheDir,
    localModel: {
      model: LOCAL_MODEL_ID,
      revision: LOCAL_MODEL_REVISION,
      dtype: 'q8'
    }
  };
}

describe('local model integrity manifest', () => {
  it('pins a single immutable revision, exact artifacts, byte total, and HTTPS URLs', () => {
    expect(LOCAL_MODEL_ID).toBe('Xenova/all-MiniLM-L6-v2');
    expect(LOCAL_MODEL_REVISION).toMatch(/^[a-f0-9]{40}$/u);
    expect(LOCAL_MODEL_DIMENSION).toBe(384);
    expect(LOCAL_MODEL_ARTIFACTS.map(artifact => artifact.path)).toEqual([
      'config.json',
      'tokenizer.json',
      'tokenizer_config.json',
      'onnx/model_quantized.onnx'
    ]);
    expect(LOCAL_MODEL_ARTIFACTS.every(artifact => artifact.bytes > 0 && /^[a-f0-9]{64}$/u.test(artifact.sha256))).toBe(true);
    expect(LOCAL_MODEL_TOTAL_BYTES).toBe(
      LOCAL_MODEL_ARTIFACTS.reduce((sum, artifact) => sum + artifact.bytes, 0)
    );
    for (const artifact of LOCAL_MODEL_ARTIFACTS) {
      const url = localModelArtifactUrl(artifact);
      expect(url).toContain(`/${LOCAL_MODEL_REVISION}/`);
      expect(url).toContain(artifact.path);
      expect(url.startsWith('https://huggingface.co/')).toBe(true);
    }
  });

  it('constructs model paths under the caller-provided root', async () => {
    const root = await temporaryDirectory();
    const directory = localModelDirectory(root);
    const artifact = LOCAL_MODEL_ARTIFACTS[3];
    expect(artifact).toBeDefined();
    if (artifact === undefined) return;

    expect(directory).toBe(join(root, 'Xenova', 'all-MiniLM-L6-v2'));
    expect(localModelArtifactPath(root, artifact)).toBe(join(directory, 'onnx', 'model_quantized.onnx'));
  });

  it('hashes files deterministically without loading a model', async () => {
    const root = await temporaryDirectory();
    const file = join(root, 'sample.bin');
    await writeFile(file, 'abc', 'utf8');

    await expect(sha256File(file)).resolves.toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
    );
  });

  it('reports a wholly missing bundle as unavailable rather than downloading it', async () => {
    const root = await temporaryDirectory();
    const verification = await verifyLocalModelBundle(root);

    expect(verification.valid).toBe(false);
    expect(verification.totalBytes).toBe(0);
    expect(verification.artifacts).toHaveLength(LOCAL_MODEL_ARTIFACTS.length);
    expect(verification.artifacts.every(artifact => !artifact.exists && !artifact.valid)).toBe(true);
  });

  it('detects a same-size corrupt artifact while retaining useful byte accounting', async () => {
    const root = await temporaryDirectory();
    const artifact = LOCAL_MODEL_ARTIFACTS[0];
    expect(artifact).toBeDefined();
    if (artifact === undefined) return;
    const target = localModelArtifactPath(root, artifact);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, Buffer.alloc(artifact.bytes, 1));

    const verification = await verifyLocalModelBundle(root);
    const checked = verification.artifacts.find(value => value.path === artifact.path);

    expect(verification.valid).toBe(false);
    expect(verification.totalBytes).toBe(artifact.bytes);
    expect(checked).toMatchObject({ exists: true, valid: false, actualBytes: artifact.bytes });
    expect(verification.artifacts.filter(value => !value.exists)).toHaveLength(LOCAL_MODEL_ARTIFACTS.length - 1);
  });
});

describe('MiniLM provider offline guards', () => {
  it('returns an unavailable health result without importing or downloading the model', async () => {
    const root = await temporaryDirectory();
    const provider = new MiniLmEmbeddingProvider(localConfig(root));

    await expect(provider.healthCheck()).resolves.toMatchObject({
      available: false,
      configured: false,
      provider: 'local',
      model: LOCAL_MODEL_ID,
      dimension: 384,
      latencyMs: null
    });
    await expect(provider.fingerprint()).resolves.toMatchObject({
      provider: 'local',
      model: LOCAL_MODEL_ID,
      revision: LOCAL_MODEL_REVISION,
      dimension: 384,
      dtype: 'q8-float32-output',
      normalized: true
    });
  });

  it('rejects any unpinned model or revision before model loading', async () => {
    const root = await temporaryDirectory();
    expect(
      () =>
        new MiniLmEmbeddingProvider({
          modelCacheDir: root,
          localModel: { model: 'other/model', revision: LOCAL_MODEL_REVISION, dtype: 'q8' }
        })
    ).toThrow(/only accepts the integrity-pinned/u);
    expect(
      () =>
        new MiniLmEmbeddingProvider({
          modelCacheDir: root,
          localModel: { model: LOCAL_MODEL_ID, revision: 'main', dtype: 'q8' }
        })
    ).toThrow(/only accepts the integrity-pinned/u);
  });
});
