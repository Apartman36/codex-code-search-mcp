import { requestWithRetry, type RetryOptions } from "./retry-policy.js";

export interface ApiClientOptions {
  readonly baseUrl: URL;
  readonly fetch: typeof fetch;
  readonly retry?: RetryOptions;
}

export class ApiClient {
  constructor(private readonly options: ApiClientOptions) {}

  async getJson<T>(path: string): Promise<T> {
    const url = new URL(path, this.options.baseUrl);
    const response = await requestWithRetry(
      () => this.options.fetch(url, { headers: { accept: "application/json" } }),
      this.options.retry,
    );
    if (!response.ok) {
      throw new Error(`API request failed with status ${response.status}`);
    }
    return (await response.json()) as T;
  }
}
