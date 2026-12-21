import { describe, expect, it } from "vitest";

import {
  refreshAccessToken,
  validateRefreshToken,
  type RefreshTokenDependencies,
  type RefreshTokenRecord,
  type RefreshTokenStore,
} from "../../src/auth/refresh-token.js";

class MemoryRefreshTokenStore implements RefreshTokenStore {
  constructor(private current: RefreshTokenRecord | null) {}

  async findByDigest(digest: string): Promise<RefreshTokenRecord | null> {
    return this.current?.digest === digest ? this.current : null;
  }

  async replaceOnce(
    previousDigest: string,
    replacement: RefreshTokenRecord,
    consumedAt: Date,
  ): Promise<boolean> {
    if (!this.current || this.current.digest !== previousDigest || this.current.consumedAt) {
      return false;
    }
    this.current = replacement;
    void consumedAt;
    return true;
  }
}

function dependencies(): RefreshTokenDependencies {
  const rawToken = "rt_fixture_family_initial_0001";
  return {
    store: new MemoryRefreshTokenStore({
      digest: `digest:${rawToken}`,
      familyId: "family-1",
      userId: "user-42",
      sessionId: "session-fixture-1",
      expiresAt: new Date("2030-02-01T00:00:00.000Z"),
      consumedAt: null,
      revokedAt: null,
    }),
    digest: async (value) => `digest:${value}`,
    randomId: () => "replacement-0002",
    issueAccessToken: async () => "access.fixture.rotated",
    clock: () => new Date("2030-01-01T00:00:00.000Z"),
  };
}

describe("refresh-token rotation", () => {
  it("validates a stored refresh token", async () => {
    const record = await validateRefreshToken(
      "rt_fixture_family_initial_0001",
      dependencies(),
    );
    expect(record.userId).toBe("user-42");
  });

  it("refreshAccessToken returns an access token and a rotated refresh token", async () => {
    const tokens = await refreshAccessToken(
      "rt_fixture_family_initial_0001",
      dependencies(),
    );
    expect(tokens).toEqual({
      accessToken: "access.fixture.rotated",
      refreshToken: "rt_fixture_family-1_replacement-0002",
    });
  });
});
