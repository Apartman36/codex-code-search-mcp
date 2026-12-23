import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, open, rename, rm, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { loadConfig } from '../src/config/config.js';
import {
  LOCAL_MODEL_ARTIFACTS,
  LOCAL_MODEL_ID,
  LOCAL_MODEL_REVISION,
  LOCAL_MODEL_TOTAL_BYTES,
  localModelArtifactPath,
  localModelArtifactUrl,
  sha256File,
  verifyLocalModelBundle
} from '../src/embeddings/local-model-manifest.js';

const force = process.argv.includes('--force');
const config = loadConfig();

async function alreadyValid(path: string, bytes: number, digest: string): Promise<boolean> {
  try {
    const info = await stat(path);
    return info.isFile() && info.size === bytes && (await sha256File(path)) === digest;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function downloadArtifact(path: string, url: string, bytes: number, digest: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.part`;
  try {
    const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(180_000) });
    if (!response.ok || response.body === null) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Download failed with HTTP ${response.status}.`);
    }
    const contentLength = response.headers.get('content-length');
    if (contentLength !== null && Number(contentLength) !== bytes) {
      await response.body.cancel();
      throw new Error(`Download size header did not match the pinned ${bytes}-byte artifact.`);
    }
    const handle = await open(temporary, 'wx');
    const hash = createHash('sha256');
    let received = 0;
    try {
      const reader = response.body.getReader();
      for (;;) {
        const result = await reader.read();
        if (result.done) break;
        received += result.value.byteLength;
        if (received > bytes) {
          await reader.cancel();
          throw new Error(`Download exceeded the pinned ${bytes}-byte artifact size.`);
        }
        hash.update(result.value);
        await handle.write(result.value);
      }
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (received !== bytes || hash.digest('hex') !== digest) {
      throw new Error(`Integrity check failed (received ${received} bytes, expected ${bytes}).`);
    }
    try {
      await rename(temporary, path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST' && code !== 'EPERM' && code !== 'EACCES') throw error;
      await chmod(path, 0o666).catch(() => undefined);
      await rm(path, { force: true });
      await rename(temporary, path);
    }
    await chmod(path, 0o444);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

console.error(`Preparing ${LOCAL_MODEL_ID} at pinned revision ${LOCAL_MODEL_REVISION}.`);
for (const artifact of LOCAL_MODEL_ARTIFACTS) {
  const path = localModelArtifactPath(config.modelCacheDir, artifact);
  if (!force && (await alreadyValid(path, artifact.bytes, artifact.sha256))) {
    console.error(`${artifact.path}: verified cached artifact`);
    continue;
  }
  if (force) {
    try {
      await chmod(path, 0o666);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    await rm(path, { force: true });
  }
  console.error(`${artifact.path}: downloading and verifying`);
  await downloadArtifact(path, localModelArtifactUrl(artifact), artifact.bytes, artifact.sha256);
}

const verification = await verifyLocalModelBundle(config.modelCacheDir);
if (!verification.valid || verification.totalBytes !== LOCAL_MODEL_TOTAL_BYTES) {
  throw new Error('The downloaded local model bundle did not pass final verification.');
}
console.error(`Local model ready: ${verification.totalBytes} bytes; all ${verification.artifacts.length} artifacts verified.`);
