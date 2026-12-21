import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import lockfile from 'proper-lockfile';

export interface WriterLockOptions {
  rootDir: string;
  staleMs: number;
}

/** Serializes Lance writers both within this process and between processes. */
export class WriterLock {
  readonly #rootDir: string;
  readonly #staleMs: number;
  #tail: Promise<void> = Promise.resolve();

  public constructor(options: WriterLockOptions) {
    this.#rootDir = options.rootDir;
    this.#staleMs = options.staleMs;
  }

  public async run<T>(operation: () => Promise<T>): Promise<T> {
    let releaseLocal!: () => void;
    const previous = this.#tail;
    this.#tail = new Promise<void>(resolve => {
      releaseLocal = resolve;
    });
    await previous;
    try {
      await mkdir(this.#rootDir, { recursive: true });
      const target = join(this.#rootDir, '.writer-lock-target');
      await mkdir(target, { recursive: true });
      const release = await lockfile.lock(target, {
        realpath: false,
        stale: this.#staleMs,
        update: Math.max(1_000, Math.floor(this.#staleMs / 3)),
        retries: {
          retries: 8,
          factor: 1.5,
          minTimeout: 50,
          maxTimeout: 1_000,
          randomize: true
        }
      });
      try {
        return await operation();
      } finally {
        await release();
      }
    } finally {
      releaseLocal();
    }
  }
}
