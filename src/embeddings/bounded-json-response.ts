export async function readBoundedJsonResponse(response: Response, maximumBytes: number): Promise<unknown> {
  const contentLength = response.headers.get('content-length');
  if (contentLength !== null) {
    const declared = Number(contentLength);
    if (!Number.isSafeInteger(declared) || declared < 0 || declared > maximumBytes) {
      await response.body?.cancel();
      throw new Error(`Provider response exceeds the ${String(maximumBytes)}-byte safety limit.`);
    }
  }
  if (response.body === null) throw new Error('Provider returned an empty response body.');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  let completed = false;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) {
        completed = true;
        break;
      }
      received += item.value.byteLength;
      if (received > maximumBytes) {
        await reader.cancel();
        completed = true;
        throw new Error(`Provider response exceeds the ${String(maximumBytes)}-byte safety limit.`);
      }
      chunks.push(item.value);
    }
  } finally {
    if (!completed) {
      await reader.cancel().catch(() => undefined);
    }
    reader.releaseLock();
  }
  const bytes = Buffer.concat(chunks, received);
  try {
    return JSON.parse(bytes.toString('utf8')) as unknown;
  } catch (error) {
    throw new Error('Provider returned invalid JSON.', { cause: error });
  }
}
