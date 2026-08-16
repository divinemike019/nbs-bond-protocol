import {
  pollVerraProject,
  fetchVerraProject,
  verifyVerraReport,
  VerraNotFoundError,
  VerraSchemaError,
  VerraNoVerifiedReportsError,
  VerraAdapterError,
  VerraMaxPagesExceededError,
  _sleep,
} from './verra-adapter';
import { MockHttpClient } from './test-helpers';

const BASE_URL = 'https://registry.verra.org/api/v1';
const PERIOD = { periodStart: '2025-01-01', periodEnd: '2025-03-31' };
const FULL_YEAR_PERIOD = { periodStart: '2025-01-01', periodEnd: '2025-12-31' };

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

/** Page-1 URL used in pagination tests (full-year period). */
const PAGE1_URL =
  `${BASE_URL}/projects/VCS-1234/monitoring-reports?verified=true&start=2025-01-01&end=2025-12-31`;
/** Page-2 URL — exactly the value stored in next_page_url on page 1. */
const PAGE2_URL =
  `${BASE_URL}/projects/VCS-1234/monitoring-reports?verified=true&start=2025-01-01&end=2025-12-31&page=2`;

/** A minimal page-1 report (Q1, verified). */
const PAGE1_REPORT = {
  report_id: 'MR-P1-001',
  verification_status: 'VERIFIED',
  verification_date: '2025-02-10',
  reporting_period_start: '2025-01-01',
  reporting_period_end: '2025-03-31',
  methodology: 'VERRA-VCS',
  carbon_sequestered_kg: 30000,
  credits_issued: 30,
};

/** A minimal page-2 report (Q3, verified). */
const PAGE2_REPORT = {
  report_id: 'MR-P2-001',
  verification_status: 'VERIFIED',
  verification_date: '2025-08-20',
  reporting_period_start: '2025-07-01',
  reporting_period_end: '2025-09-30',
  methodology: 'VERRA-VCS',
  carbon_sequestered_kg: 52000,
  credits_issued: 52,
};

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

  // ──────────────────────────────── Pagination ────────────────────────────────

  describe('pagination', () => {
    it('follows next_page_url and aggregates reports from both pages', async () => {
      const http = new MockHttpClient([{ status: 200, data: PROJECT }]);
      http.enqueueForUrl(PAGE1_URL, {
        status: 200,
        data: { reports: [PAGE1_REPORT], next_page_url: PAGE2_URL },
      });
      http.enqueueForUrl(PAGE2_URL, {
        status: 200,
        data: { reports: [PAGE2_REPORT] },
      });

      const report = await pollVerraProject('VCS-1234', FULL_YEAR_PERIOD, {
        baseUrl: BASE_URL,
        http,
      });

      // Both verified reports should be summed.
      expect(report.carbon_sequestered).toBe(PAGE1_REPORT.carbon_sequestered_kg + PAGE2_REPORT.carbon_sequestered_kg);
      expect(report.evidence.verra_report_ids).toEqual([PAGE1_REPORT.report_id, PAGE2_REPORT.report_id]);

      // Exactly 3 requests: project + page 1 + page 2.
      expect(http.calls).toHaveLength(3);
      expect(http.calls[1].url).toBe(PAGE1_URL);
      expect(http.calls[2].url).toBe(PAGE2_URL);
    });

    it('handles a single page (no next_page_url) without error', async () => {
      const http = new MockHttpClient([
        { status: 200, data: PROJECT },
        { status: 200, data: { reports: [REPORT] } },
      ]);

      const report = await pollVerraProject('VCS-1234', PERIOD, { baseUrl: BASE_URL, http });
      expect(report.carbon_sequestered).toBe(REPORT.carbon_sequestered_kg);
      expect(http.calls).toHaveLength(2);
    });

    it('handles null next_page_url as the final page sentinel', async () => {
      const http = new MockHttpClient([
        { status: 200, data: PROJECT },
        { status: 200, data: { reports: [REPORT], next_page_url: null } },
      ]);

      const report = await pollVerraProject('VCS-1234', PERIOD, { baseUrl: BASE_URL, http });
      expect(report.carbon_sequestered).toBe(REPORT.carbon_sequestered_kg);
      expect(http.calls).toHaveLength(2);
    });

    it('throws VerraMaxPagesExceededError when pagination exceeds maxPages limit', async () => {
      // Each page returns a next_page_url pointing to the next incremented page.
      const makePageUrl = (n: number) =>
        `${BASE_URL}/projects/VCS-1234/monitoring-reports?verified=true&start=2025-01-01&end=2025-12-31&page=${n}`;

      const http = new MockHttpClient([{ status: 200, data: PROJECT }]);

      // Enqueue 5 pages; each points to the next. maxPages = 3 so we abort after 3 fetches.
      for (let i = 1; i <= 5; i++) {
        const url = i === 1 ? PAGE1_URL : makePageUrl(i);
        const nextUrl = makePageUrl(i + 1);
        http.enqueueForUrl(url, {
          status: 200,
          data: { reports: [{ ...PAGE1_REPORT, report_id: `MR-PAGE-${i}` }], next_page_url: nextUrl },
        });
      }

      await expect(
        pollVerraProject('VCS-1234', FULL_YEAR_PERIOD, {
          baseUrl: BASE_URL,
          http,
          maxPages: 3,
        }),
      ).rejects.toBeInstanceOf(VerraMaxPagesExceededError);
    });

    it('stops pagination when next_page_url repeats the current URL (infinite-loop guard)', async () => {
      // Page returns itself as next_page_url → must stop after one fetch and not loop.
      const http = new MockHttpClient([{ status: 200, data: PROJECT }]);
      http.enqueueForUrl(PAGE1_URL, {
        status: 200,
        data: { reports: [PAGE1_REPORT], next_page_url: PAGE1_URL },
      });

      // Since the loop breaks, no further response is needed for PAGE1_URL.
      // The only verified report is PAGE1_REPORT (falls inside the full-year window).
      const report = await pollVerraProject('VCS-1234', FULL_YEAR_PERIOD, {
        baseUrl: BASE_URL,
        http,
      });

      expect(report.carbon_sequestered).toBe(PAGE1_REPORT.carbon_sequestered_kg);
      // project fetch + page1 (loop guard triggers, no page2 fetch)
      expect(http.calls).toHaveLength(2);
    });

    it('retries a transient 500 on an intermediate page and preserves already-fetched results', async () => {
      // Mock _sleep to avoid real delays in tests.
      jest.spyOn(require('./verra-adapter'), '_sleep').mockResolvedValue(undefined);

      const http = new MockHttpClient([{ status: 200, data: PROJECT }]);
      http.enqueueForUrl(PAGE1_URL, {
        status: 200,
        data: { reports: [PAGE1_REPORT], next_page_url: PAGE2_URL },
      });
      // First two attempts on page 2 fail with 500; third succeeds.
      http.enqueueForUrl(PAGE2_URL, { status: 500, data: { error: 'server error' } });
      http.enqueueForUrl(PAGE2_URL, { status: 500, data: { error: 'server error' } });
      http.enqueueForUrl(PAGE2_URL, {
        status: 200,
        data: { reports: [PAGE2_REPORT] },
      });

      const report = await pollVerraProject('VCS-1234', FULL_YEAR_PERIOD, {
        baseUrl: BASE_URL,
        http,
      });

      // Reports from both pages should be present.
      expect(report.carbon_sequestered).toBe(
        PAGE1_REPORT.carbon_sequestered_kg + PAGE2_REPORT.carbon_sequestered_kg,
      );
      // project + page1 + 3 attempts on page2
      expect(http.calls).toHaveLength(5);

      jest.restoreAllMocks();
    });

    it('throws VerraAdapterError when all retry attempts for a page are exhausted', async () => {
      jest.spyOn(require('./verra-adapter'), '_sleep').mockResolvedValue(undefined);

      const http = new MockHttpClient([{ status: 200, data: PROJECT }]);
      http.enqueueForUrl(PAGE1_URL, {
        status: 200,
        data: { reports: [PAGE1_REPORT], next_page_url: PAGE2_URL },
      });
      // All 3 retry attempts fail.
      http.enqueueForUrl(PAGE2_URL, { status: 500, data: {} });
      http.enqueueForUrl(PAGE2_URL, { status: 500, data: {} });
      http.enqueueForUrl(PAGE2_URL, { status: 500, data: {} });

      await expect(
        pollVerraProject('VCS-1234', FULL_YEAR_PERIOD, { baseUrl: BASE_URL, http }),
      ).rejects.toBeInstanceOf(VerraAdapterError);

      jest.restoreAllMocks();
    });

    it('retries on 429 (rate-limited) with backoff', async () => {
      jest.spyOn(require('./verra-adapter'), '_sleep').mockResolvedValue(undefined);

      const http = new MockHttpClient([{ status: 200, data: PROJECT }]);
      http.enqueueForUrl(PAGE1_URL, { status: 429, data: {} });
      http.enqueueForUrl(PAGE1_URL, { status: 429, data: {} });
      http.enqueueForUrl(PAGE1_URL, {
        status: 200,
        data: { reports: [PAGE1_REPORT] },
      });

      const report = await pollVerraProject('VCS-1234', FULL_YEAR_PERIOD, {
        baseUrl: BASE_URL,
        http,
      });

      expect(report.carbon_sequestered).toBe(PAGE1_REPORT.carbon_sequestered_kg);
      // project + 3 attempts on page1 (2×429 + 1×200)
      expect(http.calls).toHaveLength(4);

      jest.restoreAllMocks();
    });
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
});
