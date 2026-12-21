import { describe, expect, it } from "vitest";

import {
  extractBearerToken,
  validateAccessToken,
} from "../../src/auth/access-token.js";

const validClaims = {
  sub: "user-42",
  iss: "https://identity.invalid.example",
  aud: "northstar-web",
  exp: 1_900_000_000,
  iat: 1_899_999_000,
  token_use: "access",
  session_id: "session-fixture-1",
} as const;

describe("validateAccessToken", () => {
  it("verifies an access token and its authorization claims", async () => {
    const verifier = { verify: async () => validClaims };
    const claims = await validateAccessToken("access.fixture.value", verifier, {
      issuer: validClaims.iss,
      audience: validClaims.aud,
      clock: () => new Date("2030-01-01T00:00:00.000Z"),
    });
    expect(claims.sub).toBe("user-42");
  });

  it("does not accept a refresh token as an access token", async () => {
    const verifier = { verify: async () => ({ ...validClaims, token_use: "refresh" }) };
    await expect(
      validateAccessToken("refresh.fixture.value", verifier, {
        issuer: validClaims.iss,
        audience: validClaims.aud,
      }),
    ).rejects.toMatchObject({ code: "wrong-token-use" });
  });
});

describe("extractBearerToken", () => {
  it("extracts a case-insensitive bearer credential", () => {
    expect(extractBearerToken("bearer access.fixture.value")).toBe("access.fixture.value");
  });
});
