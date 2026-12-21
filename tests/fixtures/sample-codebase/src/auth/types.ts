export type TokenUse = "access" | "refresh";

export interface AccessTokenClaims {
  readonly sub: string;
  readonly iss: string;
  readonly aud: string | readonly string[];
  readonly exp: number;
  readonly iat: number;
  readonly token_use: TokenUse;
  readonly session_id: string;
}

export interface TokenVerifier {
  verify(token: string): Promise<unknown>;
}

export interface AuthSession {
  readonly userId: string;
  readonly sessionId: string;
  readonly expiresAt: Date;
}

export interface StoredTokens {
  readonly accessToken: string;
  readonly refreshToken: string;
}

export interface TokenStorage {
  read(): Promise<StoredTokens | null>;
  write(tokens: StoredTokens): Promise<void>;
  clear(): Promise<void>;
}
