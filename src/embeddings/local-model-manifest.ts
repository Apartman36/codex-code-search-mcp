import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';

export const LOCAL_MODEL_ID = 'Xenova/all-MiniLM-L6-v2';
export const LOCAL_MODEL_REVISION = '751bff37182d3f1213fa05d7196b954e230abad9';
export const LOCAL_MODEL_DIMENSION = 384;

export interface LocalModelArtifact {
  path: string;
  bytes: number;
  sha256: string;
}

export const LOCAL_MODEL_ARTIFACTS: readonly LocalModelArtifact[] = [
  {
    path: 'config.json',
    bytes: 650,
    sha256: '7135149f7cffa1a573466c6e4d8423ed73b62fd2332c575bf738a0d033f70df7'
  },
  {
    path: 'tokenizer.json',
    bytes: 711_661,
    sha256: 'da0e79933b9ed51798a3ae27893d3c5fa4a201126cef75586296df9b4d2c62a0'
  },
  {
    path: 'tokenizer_config.json',
    bytes: 366,
    sha256: '9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3'
  },
  {
    path: 'onnx/model_quantized.onnx',
    bytes: 22_972_370,
    sha256: 'afdb6f1a0e45b715d0bb9b11772f032c399babd23bfc31fed1c170afc848bdb1'
  }
] as const;

export const LOCAL_MODEL_TOTAL_BYTES = LOCAL_MODEL_ARTIFACTS.reduce((total, artifact) => total + artifact.bytes, 0);

export function localModelDirectory(modelRoot: string): string {
  return join(modelRoot, ...LOCAL_MODEL_ID.split('/'));
}

export function localModelArtifactPath(modelRoot: string, artifact: LocalModelArtifact): string {
  return join(localModelDirectory(modelRoot), ...artifact.path.split('/'));
}

export function localModelArtifactUrl(artifact: LocalModelArtifact): string {
  return `https://huggingface.co/${LOCAL_MODEL_ID}/resolve/${LOCAL_MODEL_REVISION}/${artifact.path}`;
}

export async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256');
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(path);
    stream.on('data', data => hash.update(data));
    stream.on('error', reject);
    stream.on('end', resolve);
  });
  return hash.digest('hex');
}

export interface LocalModelVerification {
  valid: boolean;
  totalBytes: number;
  artifacts: Array<LocalModelArtifact & { exists: boolean; valid: boolean; actualBytes: number }>;
}

export async function verifyLocalModelBundle(modelRoot: string): Promise<LocalModelVerification> {
  const artifacts = await Promise.all(
    LOCAL_MODEL_ARTIFACTS.map(async artifact => {
      const path = localModelArtifactPath(modelRoot, artifact);
      try {
        const file = await stat(path);
        const actualBytes = file.size;
        const valid = file.isFile() && actualBytes === artifact.bytes && (await sha256File(path)) === artifact.sha256;
        return { ...artifact, exists: true, valid, actualBytes };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        return { ...artifact, exists: false, valid: false, actualBytes: 0 };
      }
    })
  );
  return {
    valid: artifacts.every(artifact => artifact.valid),
    totalBytes: artifacts.reduce((total, artifact) => total + artifact.actualBytes, 0),
    artifacts
  };
}
