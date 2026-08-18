import { HttpClient, HttpResponse } from './http';

export interface MockResponse {
  status?: number;
  data: unknown;
}

/**
 * Injectable mock of the upstream HTTP surface.
 *
 * Two complementary modes can be mixed:
 *
 * **Queue mode** (original) – responses are consumed in FIFO order regardless
 * of the requested URL.  Pass them as the first constructor argument.
 *
 * **URL-keyed mode** – responses are looked up by exact URL before falling
 * back to the queue.  Pass a `Record<string, MockResponse | Error>` as the
 * second constructor argument, or call `mockUrl(url, response)` at any time.
 * This makes it easy to test paginated flows where the adapter follows a
 * `next_page_url` that differs from the initial request URL.
 *
 * If a URL-keyed response is found it is **not** consumed; subsequent calls to
 * the same URL return the same response.  Use the queue for call-order-
 * sensitive assertions and URL-keyed maps for URL-sensitive routing.
 */
export class MockHttpClient implements HttpClient {
  calls: Array<{ url: string; method: 'get' | 'post'; body?: unknown }> = [];
  private responses: Array<MockResponse | Error>;
  private urlMap: Map<string, MockResponse | Error>;

  constructor(
    responses: Array<MockResponse | Error> = [],
    urlResponses: Record<string, MockResponse | Error> = {},
  ) {
    this.responses = [...responses];
    this.urlMap = new Map(Object.entries(urlResponses));
  }

  /** Register (or replace) a response for a specific URL. */
  mockUrl(url: string, response: MockResponse | Error): void {
    this.urlMap.set(url, response);
  }

  enqueue(response: MockResponse | Error): void {
    this.responses.push(response);
  }

  private take(url: string): MockResponse | Error {
    // URL-keyed responses take priority and are not consumed.
    if (this.urlMap.has(url)) {
      return this.urlMap.get(url)!;
    }
    const response = this.responses.shift();
    if (response === undefined) {
      throw new Error(`MockHttpClient: no queued response for ${url}`);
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
