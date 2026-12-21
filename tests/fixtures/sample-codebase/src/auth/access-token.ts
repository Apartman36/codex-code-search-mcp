import type { AccessTokenClaims, TokenVerifier } from "./types.js";

export class AccessTokenValidationError extends Error {
  constructor(
    message: string,
    readonly code:
      | "malformed"
      | "invalid-signature"
      | "wrong-issuer"
      | "wrong-audience"
      | "wrong-token-use"
      | "expired",
  ) {
    super(message);
    this.name = "AccessTokenValidationError";
  }
}

export interface AccessTokenValidationOptions {
  readonly issuer: string;
  readonly audience: string;
  readonly clock?: () => Date;
  readonly clockToleranceSeconds?: number;
}

/** Extract a case-insensitive Bearer credential without accepting other schemes. */
export function extractBearerToken(header: string | undefined): string {
  const match = /^Bearer\s+([^\s]+)$/i.exec(header?.trim() ?? "");
  if (!match?.[1]) {
    throw new AccessTokenValidationError("A Bearer access token is required", "malformed");
  }
  return match[1];
}

/** Verify the access-token signature and all authorization-relevant claims. */
export async function validateAccessToken(
  token: string,
  verifier: TokenVerifier,
  options: AccessTokenValidationOptions,
): Promise<AccessTokenClaims> {
  let untrustedClaims: unknown;
  try {
    untrustedClaims = await verifier.verify(token);
  } catch {
    throw new AccessTokenValidationError("Access-token signature verification failed", "invalid-signature");
  }

  if (!isAccessTokenClaims(untrustedClaims)) {
    throw new AccessTokenValidationError("Required access-token claims are missing", "malformed");
  }
  if (untrustedClaims.iss !== options.issuer) {
    throw new AccessTokenValidationError("Unexpected access-token issuer", "wrong-issuer");
  }
  const audiences = Array.isArray(untrustedClaims.aud) ? untrustedClaims.aud : [untrustedClaims.aud];
  if (!audiences.includes(options.audience)) {
    throw new AccessTokenValidationError("Unexpected access-token audience", "wrong-audience");
  }
  if (untrustedClaims.token_use !== "access") {
    throw new AccessTokenValidationError("A refresh token cannot authorize an API request", "wrong-token-use");
  }

  const nowSeconds = Math.floor((options.clock?.() ?? new Date()).getTime() / 1000);
  const tolerance = options.clockToleranceSeconds ?? 0;
  if (untrustedClaims.exp + tolerance <= nowSeconds) {
    throw new AccessTokenValidationError("Access token has expired", "expired");
  }
  return untrustedClaims;
}

function isAccessTokenClaims(value: unknown): value is AccessTokenClaims {
  if (typeof value !== "object" || value === null) return false;
  const claims = value as Record<string, unknown>;
  const audienceIsValid =
    typeof claims.aud === "string" ||
    (Array.isArray(claims.aud) && claims.aud.every((entry) => typeof entry === "string"));
  return (
    typeof claims.sub === "string" &&
    typeof claims.iss === "string" &&
    audienceIsValid &&
    typeof claims.exp === "number" &&
    typeof claims.iat === "number" &&
    typeof claims.session_id === "string" &&
    typeof claims.token_use === "string"
  );
}
