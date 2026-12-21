import {
  extractBearerToken,
  validateAccessToken,
  type AccessTokenValidationOptions,
} from "./access-token.js";
import type { AccessTokenClaims, TokenVerifier } from "./types.js";

export interface RequestLike {
  readonly headers: Readonly<Record<string, string | undefined>>;
  auth?: AccessTokenClaims;
}

export interface ResponseLike {
  status(code: number): ResponseLike;
  json(body: unknown): void;
}

export type Next = () => void;

/** Build middleware that authenticates API requests with validated access claims. */
export function requireAuthentication(
  verifier: TokenVerifier,
  validation: AccessTokenValidationOptions,
) {
  return async (request: RequestLike, response: ResponseLike, next: Next): Promise<void> => {
    try {
      const token = extractBearerToken(request.headers.authorization);
      request.auth = await validateAccessToken(token, verifier, validation);
      next();
    } catch {
      response.status(401).json({ error: "unauthorized" });
    }
  };
}
