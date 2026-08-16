import { HttpClient, HttpResponse } from './http';

export interface MockResponse {
  status?: number;
  data: unknown;
}

/**
 * Injectable mock of the upstream HTTP surface.
 *
 * Supports two routing modes that can be combined freely:
 *
 * 1. **Sequential queue** (original behaviour) — pass an array of responses
 *    to the constructor or call `enqueue()`. Responses are consumed in
 *    order for any URL that has no URL-keyed entry.
 *
 * 2. **URL-keyed map** — call `enqueueForUrl(url, response)` to register a
 *    response for a specific URL. URL-keyed responses take precedence over
 *    the sequential queue. When multiple responses are registered for the
 *    same URL they are consumed in order (FIFO), so multi-page pagination
 *    can be exercised by enqueuing one response per page for each URL.
 *
 * Both modes accept `Error` instances as responses to exercise error paths.
 */
export class MockHttpClient implements HttpClient {
  calls: Array<{ url: string; method: 'get' | 'post'; body?: unknown }> = [];
  private queue: Array<MockResponse | Error>;
  private urlMap: Map<string, Array<MockResponse | Error>> = new Map();

  constructor(responses: Array<MockResponse | Error> = []) {
    this.queue = [...responses];
  }

  /** Append a response to the sequential queue (no URL affinity). */
  enqueue(response: MockResponse | Error): void {
    this.queue.push(response);
  }

  /**
   * Register a response for a specific URL.
   * Multiple calls for the same URL accumulate in FIFO order.
   */
  enqueueForUrl(url: string, response: MockResponse | Error): void {
    const existing = this.urlMap.get(url);
    if (existing) {
      existing.push(response);
    } else {
      this.urlMap.set(url, [response]);
    }
  }

  private take(url: string): MockResponse | Error {
    // URL-keyed responses take precedence.
    const urlQueue = this.urlMap.get(url);
    if (urlQueue && urlQueue.length > 0) {
      return urlQueue.shift()!;
    }

    // Fall back to the sequential queue.
    const response = this.queue.shift();
    if (!response) {
      throw new Error(`MockHttpClient: no queued response for request to ${url}`);
    }
    return response;
  }

  private resolve(response: MockResponse | Error): HttpResponse<unknown> {
    if (response instanceof Error) {
      throw response;
    }
    return { status: response.status ?? 200, data: response.data };
  }

  async get<T>(url: string): Promise<HttpResponse<T>> {
    this.calls.push({ url, method: 'get' });
    return this.resolve(this.take(url)) as HttpResponse<T>;
  }

  async post<T>(url: string, body: unknown): Promise<HttpResponse<T>> {
    this.calls.push({ url, method: 'post', body });
    return this.resolve(this.take(url)) as HttpResponse<T>;
  }
}
