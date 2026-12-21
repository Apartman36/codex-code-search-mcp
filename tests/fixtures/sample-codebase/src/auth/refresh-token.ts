import type { StoredTokens } from "./types.js";

export interface RefreshTokenRecord {
  readonly digest: string;
  readonly familyId: string;
  readonly userId: string;
  readonly sessionId: string;
  readonly expiresAt: Date;
  readonly consumedAt: Date | null;
  readonly revokedAt: Date | null;
}

export interface RefreshTokenStore {
  findByDigest(digest: string): Promise<RefreshTokenRecord | null>;
  replaceOnce(
    previousDigest: string,
    replacement: RefreshTokenRecord,
    consumedAt: Date,
  ): Promise<boolean>;
}

export interface RefreshTokenDependencies {
  readonly store: RefreshTokenStore;
  readonly digest: (token: string) => Promise<string>;
  readonly randomId: () => string;
  readonly issueAccessToken: (userId: string, sessionId: string) => Promise<string>;
  readonly clock?: () => Date;
  readonly lifetimeMs?: number;
}

export class RefreshTokenValidationError extends Error {
  constructor(
    message: string,
    readonly code: "invalid" | "expired" | "revoked" | "reused",
  ) {
    super(message);
    this.name = "RefreshTokenValidationError";
  }
}

/** Validate an opaque refresh credential against its server-side record. */
export async function validateRefreshToken(
  rawToken: string,
  dependencies: RefreshTokenDependencies,
): Promise<RefreshTokenRecord> {
  if (!rawToken.startsWith("rt_fixture_") || rawToken.length < 20) {
    throw new RefreshTokenValidationError("Refresh token has an invalid format", "invalid");
  }

  const tokenDigest = await dependencies.digest(rawToken);
  const record = await dependencies.store.findByDigest(tokenDigest);
  if (!record) {
    throw new RefreshTokenValidationError("Refresh token is unknown", "invalid");
  }
  if (record.revokedAt) {
    throw new RefreshTokenValidationError("Refresh-token family was revoked", "revoked");
  }
  if (record.consumedAt) {
    throw new RefreshTokenValidationError("Refresh token was already used", "reused");
  }
  const now = dependencies.clock?.() ?? new Date();
  if (record.expiresAt.getTime() <= now.getTime()) {
    throw new RefreshTokenValidationError("Refresh token has expired", "expired");
  }
  return record;
}

/** Atomically consume a refresh token and replace it with a one-time successor. */
export async function rotateRefreshToken(
  rawToken: string,
  dependencies: RefreshTokenDependencies,
): Promise<{ rawToken: string; record: RefreshTokenRecord }> {
  const current = await validateRefreshToken(rawToken, dependencies);
  const now = dependencies.clock?.() ?? new Date();
  const replacementRawToken = `rt_fixture_${current.familyId}_${dependencies.randomId()}`;
  const replacement: RefreshTokenRecord = {
    ...current,
    digest: await dependencies.digest(replacementRawToken),
    expiresAt: new Date(now.getTime() + (dependencies.lifetimeMs ?? 30 * 24 * 60 * 60 * 1000)),
    consumedAt: null,
    revokedAt: null,
  };

  const replaced = await dependencies.store.replaceOnce(current.digest, replacement, now);
  if (!replaced) {
    throw new RefreshTokenValidationError("Concurrent refresh-token reuse was detected", "reused");
  }
  return { rawToken: replacementRawToken, record: replacement };
}

/** Refresh the application access token and rotate the matching refresh token. */
export async function refreshAccessToken(
  currentRefreshToken: string,
  dependencies: RefreshTokenDependencies,
): Promise<StoredTokens> {
  const rotated = await rotateRefreshToken(currentRefreshToken, dependencies);
  const accessToken = await dependencies.issueAccessToken(
    rotated.record.userId,
    rotated.record.sessionId,
  );
  return { accessToken, refreshToken: rotated.rawToken };
}
