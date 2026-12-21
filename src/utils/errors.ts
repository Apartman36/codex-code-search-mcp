export class CodeSearchError extends Error {
  public readonly code: string;
  public readonly retryable: boolean;

  public constructor(code: string, message: string, options?: { cause?: unknown; retryable?: boolean }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'CodeSearchError';
    this.code = code;
    this.retryable = options?.retryable ?? false;
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function rethrowIfCancelled(error: unknown, signal?: AbortSignal): void {
  if (signal?.aborted === true) {
    const reason: unknown = signal.reason;
    throw reason instanceof Error ? reason : new DOMException('Operation cancelled.', 'AbortError');
  }
  if (error instanceof CodeSearchError && error.code === 'GIT_CANCELLED') throw error;
}
