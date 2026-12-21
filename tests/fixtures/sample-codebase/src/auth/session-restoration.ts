import { AccessTokenValidationError, validateAccessToken } from "./access-token.js";
import { refreshAccessToken, type RefreshTokenDependencies } from "./refresh-token.js";
import type {
  AccessTokenClaims,
  AuthSession,
  TokenStorage,
  TokenVerifier,
} from "./types.js";

export interface SessionRestorationDependencies {
  readonly storage: TokenStorage;
  readonly verifier: TokenVerifier;
  readonly issuer: string;
  readonly audience: string;
  readonly refresh: RefreshTokenDependencies;
  readonly clock?: () => Date;
}

/** Restore a browser session, rotating the refresh credential only when necessary. */
export async function restoreUserSession(
  dependencies: SessionRestorationDependencies,
): Promise<AuthSession | null> {
  const tokens = await dependencies.storage.read();
  if (!tokens) return null;

  try {
    const claims = await validateAccessToken(tokens.accessToken, dependencies.verifier, {
      issuer: dependencies.issuer,
      audience: dependencies.audience,
      clock: dependencies.clock ?? (() => new Date()),
    });
    return sessionFromClaims(claims);
  } catch (error) {
    if (!(error instanceof AccessTokenValidationError) || error.code !== "expired") {
      await dependencies.storage.clear();
      return null;
    }
  }

  try {
    const rotatedTokens = await refreshAccessToken(tokens.refreshToken, dependencies.refresh);
    await dependencies.storage.write(rotatedTokens);
    const claims = await validateAccessToken(rotatedTokens.accessToken, dependencies.verifier, {
      issuer: dependencies.issuer,
      audience: dependencies.audience,
      clock: dependencies.clock ?? (() => new Date()),
    });
    return sessionFromClaims(claims);
  } catch {
    await dependencies.storage.clear();
    return null;
  }
}

function sessionFromClaims(claims: AccessTokenClaims): AuthSession {
  return {
    userId: claims.sub,
    sessionId: claims.session_id,
    expiresAt: new Date(claims.exp * 1000),
  };
}
