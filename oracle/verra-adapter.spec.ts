import {
  pollVerraProject,
  fetchVerraProject,
  verifyVerraReport,
  VerraNotFoundError,
  VerraSchemaError,
  VerraNoVerifiedReportsError,
  VerraAdapterError,
  DEFAULT_MAX_PAGES,
} from './verra-adapter';
import { MockHttpClient } from './test-helpers';

const BASE_URL = 'https://registry.verra.org/api/v1';
const PERIOD = { periodStart: '2025-01-01', periodEnd: '2025-03-31' };

const PROJECT = {
  project_id: 'VCS-1234',
  name: 'Loreto Reforestation Corridor',
  registry: 'VERRA-VCS',
  status: 'ACTIVE',
  methodologies: ['VERRA-VCS'],
};

const REPORT = {
  report_id: 'MR-2024-0112',
  verification_status: 'VERIFIED',
  verification_date: '2025-02-10',
  reporting_period_start: '2025-01-01',
  reporting_period_end: '2025-03-31',
  methodology: 'VERRA-VCS',
  carbon_sequestered_kg: 50000,
  credits_issued: 50,
};

// Stable page URLs used by pagination tests
const PAGE1_URL = `${BASE_URL}/projects/VCS-1234/monitoring-reports?verified=true&start=2025-01-01&end=2025-03-31`;
const PAGE2_URL = `${BASE_URL}/projects/VCS-1234/monitoring-reports?verified=true&page=2`;

describe('pollVerraProject', () => {
  it('produces a validated report with evidence hash for verified reports', async () => {
    const http = new MockHttpClient([
      { status: 200, data: PROJECT },
      { status: 200, data: { reports: [REPORT] } },
    ]);

    const report = await pollVerraProject('VCS-1234', PERIOD, { baseUrl: BASE_URL, http });

    expect(report.project_id).toBe('VCS-1234');
    expect(report.period_start).toBe('2025-01-01');
    expect(report.period_end).toBe('2025-03-31');
    expect(report.carbon_sequestered).toBe(50000);
    expect(report.methodology).toBe('VERRA-VCS');
    expect(report.ipfs_evidence_hash).toMatch(/^Qm[1-9A-HJ-NP-Za-km-z]{44}$/);
    expect(report.evidence.verra_report_ids).toEqual(['MR-2024-0112']);
    expect(http.calls).toHaveLength(2);
  });

  it('sums carbon across multiple verified reports in the period', async () => {
    const http = new MockHttpClient([
      { status: 200, data: PROJECT },
      {
        status: 200,
        data: {
          reports: [
            { ...REPORT, carbon_sequestered_kg: 10000 },
            { ...REPORT, report_id: 'MR-2', carbon_sequestered_kg: 20000 },
            { ...REPORT, report_id: 'MR-3', verification_status: 'PENDING' },
          ],
        },
      },
    ]);

    const report = await pollVerraProject('VCS-1234', PERIOD, { baseUrl: BASE_URL, http });
    expect(report.carbon_sequestered).toBe(30000);
    expect(report.evidence.verra_report_ids).toEqual(['MR-2024-0112', 'MR-2']);
  });

  it('throws VerraNotFoundError on a 404 project lookup', async () => {
    const http = new MockHttpClient([{ status: 404, data: {} }]);
    await expect(
      pollVerraProject('missing', PERIOD, { baseUrl: BASE_URL, http }),
    ).rejects.toBeInstanceOf(VerraNotFoundError);
  });

  it('throws VerraSchemaError when the project payload violates the schema', async () => {
    const http = new MockHttpClient([{ status: 200, data: { project_id: 123 } }]);
    await expect(
      pollVerraProject('VCS-1234', PERIOD, { baseUrl: BASE_URL, http }),
    ).rejects.toBeInstanceOf(VerraSchemaError);
  });

  it('throws VerraSchemaError when the report list payload violates the schema', async () => {
    const http = new MockHttpClient([
      { status: 200, data: PROJECT },
      { status: 200, data: { reports: [{ report_id: 'x', verification_status: 'VERIFIED' }] } },
    ]);
    await expect(
      pollVerraProject('VCS-1234', PERIOD, { baseUrl: BASE_URL, http }),
    ).rejects.toBeInstanceOf(VerraSchemaError);
  });

  it('throws VerraNoVerifiedReportsError when no verified reports cover the period', async () => {
    const http = new MockHttpClient([
      { status: 200, data: PROJECT },
      { status: 200, data: { reports: [{ ...REPORT, verification_status: 'REJECTED' }] } },
    ]);
    await expect(
      pollVerraProject('VCS-1234', PERIOD, { baseUrl: BASE_URL, http }),
    ).rejects.toBeInstanceOf(VerraNoVerifiedReportsError);
  });

  it('throws VerraAdapterError on a non-2xx registry response', async () => {
    const http = new MockHttpClient([
      { status: 500, data: { error: 'boom' } },
    ]);
    await expect(
      pollVerraProject('VCS-1234', PERIOD, { baseUrl: BASE_URL, http }),
    ).rejects.toBeInstanceOf(VerraAdapterError);
  });

  // ─────────────────────────── Pagination tests ────────────────────────────

  it('follows next_page_url and accumulates reports from all pages', async () => {
    const page2Report = {
      ...REPORT,
      report_id: 'MR-2024-0115',
      carbon_sequestered_kg: 30000,
      credits_issued: 30,
    };

    // Project fetch uses the queue; page fetches are URL-keyed so the
    // paginator can request each URL independently.
    const http = new MockHttpClient(
      [{ status: 200, data: PROJECT }],
      {
        [PAGE1_URL]: {
          status: 200,
          data: { reports: [REPORT], next_page_url: PAGE2_URL },
        },
        [PAGE2_URL]: {
          status: 200,
          data: { reports: [page2Report] }, // no next_page_url → last page
        },
      },
    );

    const report = await pollVerraProject('VCS-1234', PERIOD, { baseUrl: BASE_URL, http });

    // Should sum carbon from both pages
    expect(report.carbon_sequestered).toBe(80000);
    expect(report.evidence.verra_report_ids).toEqual(['MR-2024-0112', 'MR-2024-0115']);
    // project GET + 2 page GETs = 3 calls total
    expect(http.calls).toHaveLength(3);
    expect(http.calls[1].url).toBe(PAGE1_URL);
    expect(http.calls[2].url).toBe(PAGE2_URL);
  });

  it('filters reports across pages — only VERIFIED ones within the period are counted', async () => {
    const outOfPeriod = {
      ...REPORT,
      report_id: 'MR-OUT',
      reporting_period_start: '2024-01-01',
      reporting_period_end: '2024-03-31',
    };
    const rejectedPage2 = {
      ...REPORT,
      report_id: 'MR-REJ',
      verification_status: 'REJECTED',
      carbon_sequestered_kg: 99999,
    };

    const http = new MockHttpClient(
      [{ status: 200, data: PROJECT }],
      {
        [PAGE1_URL]: {
          status: 200,
          data: { reports: [REPORT, outOfPeriod], next_page_url: PAGE2_URL },
        },
        [PAGE2_URL]: {
          status: 200,
          data: { reports: [rejectedPage2] },
        },
      },
    );

    const report = await pollVerraProject('VCS-1234', PERIOD, { baseUrl: BASE_URL, http });
    expect(report.carbon_sequestered).toBe(50000); // only REPORT passes both filters
    expect(report.evidence.verra_report_ids).toEqual(['MR-2024-0112']);
  });

  it('aborts pagination and warns when MAX_PAGES is exceeded', async () => {
    // Create a mock where every page URL always returns another next_page_url
    // pointing to the *next* numbered page, so the loop would run forever
    // without the MAX_PAGES guard.
    const maxPages = 3;
    const urlMap: Record<string, { status: number; data: unknown }> = {};
    for (let i = 1; i <= maxPages + 2; i++) {
      const url =
        i === 1
          ? PAGE1_URL
          : `${BASE_URL}/projects/VCS-1234/monitoring-reports?verified=true&page=${i}`;
      const nextUrl = `${BASE_URL}/projects/VCS-1234/monitoring-reports?verified=true&page=${i + 1}`;
      urlMap[url] = {
        status: 200,
        data: {
          reports: [{ ...REPORT, report_id: `MR-P${i}`, carbon_sequestered_kg: 1000 * i }],
          next_page_url: nextUrl,
        },
      };
    }

    const http = new MockHttpClient([{ status: 200, data: PROJECT }], urlMap);

    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    const report = await pollVerraProject('VCS-1234', PERIOD, {
      baseUrl: BASE_URL,
      http,
      maxPages,
    });

    // Only maxPages pages should have been fetched
    expect(http.calls).toHaveLength(maxPages + 1); // +1 for project fetch
    // Warning should have been emitted
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('MAX_PAGES'),
    );
    // Carbon should be the sum from the fetched pages only (1000+2000+3000)
    expect(report.carbon_sequestered).toBe(6000);

    warnSpy.mockRestore();
  });

  it('ignores a self-referential next_page_url and stops pagination', async () => {
    // The server echoes PAGE1_URL as next_page_url — should stop after one page.
    const http = new MockHttpClient(
      [{ status: 200, data: PROJECT }],
      {
        [PAGE1_URL]: {
          status: 200,
          data: { reports: [REPORT], next_page_url: PAGE1_URL },
        },
      },
    );

    const report = await pollVerraProject('VCS-1234', PERIOD, { baseUrl: BASE_URL, http });

    expect(report.carbon_sequestered).toBe(50000);
    // project GET + 1 page GET (no second page fetched)
    expect(http.calls).toHaveLength(2);
  });

  it('retries on a 429 response and succeeds on the next attempt', async () => {
    // Page 2 first returns 429, then succeeds.
    const page2Report = {
      ...REPORT,
      report_id: 'MR-PAGE2',
      carbon_sequestered_kg: 25000,
      credits_issued: 25,
    };

    const http = new MockHttpClient([{ status: 200, data: PROJECT }]);
    // Page 1: success
    http.mockUrl(PAGE1_URL, {
      status: 200,
      data: { reports: [REPORT], next_page_url: PAGE2_URL },
    });
    // Page 2: rate-limited once, then succeeds
    let page2Calls = 0;
    const originalGet = http.get.bind(http);
    http.get = async <T>(url: string) => {
      if (url === PAGE2_URL) {
        page2Calls++;
        if (page2Calls === 1) {
          return { status: 429, data: {} } as import('./http').HttpResponse<T>;
        }
        return { status: 200, data: { reports: [page2Report] } } as import('./http').HttpResponse<T>;
      }
      return originalGet<T>(url);
    };

    // Use a tiny backoff delay to keep the test fast
    const report = await pollVerraProject('VCS-1234', PERIOD, { baseUrl: BASE_URL, http });

    expect(page2Calls).toBe(2); // one 429 + one success
    expect(report.carbon_sequestered).toBe(75000); // 50000 + 25000
    expect(report.evidence.verra_report_ids).toEqual(['MR-2024-0112', 'MR-PAGE2']);
  }, 10_000);

  it('throws VerraAdapterError when a page exhausts all retry attempts with 500', async () => {
    const http = new MockHttpClient(
      [{ status: 200, data: PROJECT }],
      {
        [PAGE1_URL]: { status: 500, data: { error: 'internal' } },
      },
    );

    await expect(
      pollVerraProject('VCS-1234', PERIOD, { baseUrl: BASE_URL, http }),
    ).rejects.toBeInstanceOf(VerraAdapterError);
  }, 10_000);

  it('DEFAULT_MAX_PAGES is 100', () => {
    expect(DEFAULT_MAX_PAGES).toBe(100);
  });
});

describe('fetchVerraProject', () => {
  it('validates and normalizes a project record', async () => {
    const http = new MockHttpClient([{ status: 200, data: PROJECT }]);
    const project = await fetchVerraProject('VCS-1234', { baseUrl: BASE_URL, http });
    expect(project.name).toBe('Loreto Reforestation Corridor');
    expect(project.status).toBe('ACTIVE');
  });
});

describe('verifyVerraReport', () => {
  it('returns true when a verified report exists in the period', async () => {
    const http = new MockHttpClient([{ status: 200, data: { reports: [REPORT] } }]);
    await expect(
      verifyVerraReport('VCS-1234', '2025-01-01', '2025-03-31', { baseUrl: BASE_URL, http }),
    ).resolves.toBe(true);
  });

  it('returns false when no verified report exists in the period', async () => {
    const http = new MockHttpClient([
      { status: 200, data: { reports: [{ ...REPORT, reporting_period_start: '2024-01-01' }] } },
    ]);
    await expect(
      verifyVerraReport('VCS-1234', '2025-01-01', '2025-03-31', { baseUrl: BASE_URL, http }),
    ).resolves.toBe(false);
  });

  it('follows pagination when verifying and returns true if any page has a verified report', async () => {
    const verifyPage1Url = `${BASE_URL}/projects/VCS-1234/monitoring-reports?verified=true&start=2025-01-01&end=2025-03-31`;
    const http = new MockHttpClient(
      [],
      {
        [verifyPage1Url]: {
          status: 200,
          data: {
            reports: [{ ...REPORT, verification_status: 'REJECTED' }],
            next_page_url: PAGE2_URL,
          },
        },
        [PAGE2_URL]: {
          status: 200,
          data: { reports: [REPORT] }, // verified report on page 2
        },
      },
    );

    await expect(
      verifyVerraReport('VCS-1234', '2025-01-01', '2025-03-31', { baseUrl: BASE_URL, http }),
    ).resolves.toBe(true);
  });
});
