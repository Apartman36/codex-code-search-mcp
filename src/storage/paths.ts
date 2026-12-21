import { resolve, join, relative, isAbsolute, sep } from 'node:path';
import { CodeSearchError } from '../utils/errors.js';
import { shortHash } from '../utils/hash.js';

const SAFE_COMPONENT = /^[\p{L}\p{N}._-]+$/u;
const SAFE_TABLE = /^[A-Za-z][A-Za-z0-9_]{0,62}$/u;

export function assertStorageComponent(value: string, label: string): string {
  if (
    value.length === 0 ||
    value.length > 160 ||
    value === '.' ||
    value === '..' ||
    !SAFE_COMPONENT.test(value)
  ) {
    throw new CodeSearchError('INVALID_STORAGE_NAME', `${label} is not a safe storage name.`);
  }
  return value;
}

export function assertTableName(value: string): string {
  if (!SAFE_TABLE.test(value)) {
    throw new CodeSearchError('INVALID_TABLE_NAME', 'LanceDB table name is invalid.');
  }
  return value;
}

export function assertDescendant(root: string, candidate: string): void {
  const normalizedRoot = resolve(root);
  const normalizedCandidate = resolve(candidate);
  const difference = relative(normalizedRoot, normalizedCandidate);
  if (
    difference.length === 0 ||
    difference === '..' ||
    difference.startsWith(`..${sep}`) ||
    isAbsolute(difference)
  ) {
    throw new CodeSearchError('STORAGE_PATH_ESCAPE', 'Storage path does not resolve below its expected root.');
  }
}

export class StoragePaths {
  public readonly root: string;
  public readonly codebases: string;
  public readonly registry: string;

  public constructor(dataDir: string) {
    this.root = resolve(dataDir, 'indexes');
    this.codebases = join(this.root, 'c');
    this.registry = join(this.root, 'registry.json');
  }

  public codebase(codebaseId: string): string {
    assertStorageComponent(codebaseId, 'Codebase ID');
    const result = join(this.codebases, shortHash(codebaseId, 16));
    assertDescendant(this.codebases, result);
    return result;
  }

  public generations(codebaseId: string): string {
    return join(this.codebase(codebaseId), 'g');
  }

  public generation(codebaseId: string, generation: string): string {
    const parent = this.generations(codebaseId);
    assertStorageComponent(generation, 'Generation');
    const result = join(parent, shortHash(generation, 16));
    assertDescendant(parent, result);
    return result;
  }

  public staging(codebaseId: string): string {
    return join(this.codebase(codebaseId), 's');
  }

  public statusMetadata(codebaseId: string): string {
    return join(this.codebase(codebaseId), 'status.json');
  }

  public stage(codebaseId: string, generation: string, token: string): string {
    const parent = this.staging(codebaseId);
    assertStorageComponent(generation, 'Generation');
    assertStorageComponent(token, 'Stage token');
    const name = `${shortHash(generation, 12)}-${token.slice(0, 8)}`;
    const result = join(parent, name);
    assertDescendant(parent, result);
    return result;
  }

  public current(codebaseId: string): string {
    return join(this.codebase(codebaseId), 'current.json');
  }

  public manifest(codebaseId: string, generation: string): string {
    return join(this.generation(codebaseId, generation), 'manifest.json');
  }

  public databaseIn(directory: string): string {
    return join(directory, 'db');
  }
}
