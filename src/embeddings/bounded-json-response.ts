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
  for (;;) {
    const item = await reader.read();
    if (item.done) break;
    received += item.value.byteLength;
    if (received > maximumBytes) {
      await reader.cancel();
      throw new Error(`Provider response exceeds the ${String(maximumBytes)}-byte safety limit.`);
    }
    chunks.push(item.value);
  }
  const bytes = Buffer.concat(chunks, received);
  try {
    return JSON.parse(bytes.toString('utf8')) as unknown;
  } catch (error) {
    throw new Error('Provider returned invalid JSON.', { cause: error });
  }
}
