import pLimit, { type LimitFunction } from 'p-limit';

const remoteProviderLimit = pLimit(2);
const localInferenceLimit = pLimit(1);

function cancellationReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new DOMException('Operation cancelled.', 'AbortError');
}

async function runLimited<T>(limit: LimitFunction, signal: AbortSignal | undefined, operation: () => Promise<T>): Promise<T> {
  signal?.throwIfAborted();
  const scheduled = limit(async () => {
    signal?.throwIfAborted();
    return operation();
  });
  if (signal === undefined) return scheduled;
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(cancellationReason(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    scheduled.then(
      value => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      error => {
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    );
  });
}

export function runRemoteProviderTask<T>(signal: AbortSignal | undefined, operation: () => Promise<T>): Promise<T> {
  return runLimited(remoteProviderLimit, signal, operation);
}

export function runLocalInferenceTask<T>(signal: AbortSignal | undefined, operation: () => Promise<T>): Promise<T> {
  return runLimited(localInferenceLimit, signal, operation);
}
