export function normalizeSecureProviderBaseUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== 'https:') throw new Error('OpenRouter base URL must use HTTPS.');
  if (url.username !== '' || url.password !== '') throw new Error('OpenRouter base URL must not contain credentials.');
  if (url.search !== '' || url.hash !== '') throw new Error('OpenRouter base URL must not contain a query or fragment.');
  url.pathname = url.pathname.replace(/\/+$/u, '');
  return url.toString().replace(/\/$/u, '');
}
