export interface StorageUploadSession {
  readonly uploadId: string;
  readonly accessToken: string;
  readonly expiresAt: Date;
}

export interface StorageTokenClient {
  renewUploadCredential(uploadId: string): Promise<StorageUploadSession>;
}

/**
 * Duplicate symbol used as a retrieval distractor: this renews a cloud-storage
 * upload credential and never reads or rotates an application refresh token.
 */
export async function refreshAccessToken(
  session: StorageUploadSession,
  client: StorageTokenClient,
): Promise<StorageUploadSession> {
  return client.renewUploadCredential(session.uploadId);
}
