import { z } from 'zod';
import { createAxiosHttpClient, HttpClient } from './http';
import { buildOracleReport } from './report';
import {
  VerraProjectSchema,
  VerraReportListSchema,
  VerraProject,
  VerraMonitoringReport,
  METHODOLOGY,
} from './schemas';

const DEFAULT_REGISTRY_URL =
  process.env.VERRA_REGISTRY_URL || 'https://registry.verra.org/api/v1';

/**
 * Maximum number of pages the paginator will follow before aborting.
 * Prevents an infinite loop if a buggy server always returns a non-null
 * `next_page_url`.  Override via `VerraAdapterOptions.maxPages`.
 */
export const DEFAULT_MAX_PAGES = 100;

export interface VerraAdapterOptions {
  baseUrl?: string;
  http?: HttpClient;
  timeoutMs?: number;
  /** Cap on the number of paginated report-list pages to fetch (default: 100). */
  maxPages?: number;
}

export class VerraAdapterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VerraAdapterError';
  }
}

export class VerraNotFoundError extends VerraAdapterError {
  constructor(projectId: string) {
    super(`Verra project not found: ${projectId}`);
    this.name = 'VerraNotFoundError';
  }
}

export class VerraSchemaError extends VerraAdapterError {
  constructor(source: string, issues: z.ZodIssue[]) {
    super(`Verra response for ${source} failed schema validation: ${issues[0]?.message ?? 'unknown issue'}`);
    this.name = 'VerraSchemaError';
  }
}

export class VerraNoVerifiedReportsError extends VerraAdapterError {
  constructor(projectId: string, periodStart: string, periodEnd: string) {
    super(
      `No VERIFIED Verra monitoring reports for project ${projectId} in period ${periodStart}..${periodEnd}`,
    );
    this.name = 'VerraNoVerifiedReportsError';
  }
}

/** Validate a single report, keeping only VERIFIED reports inside the window. */
export function filterVerifiedReports(
  reports: VerraMonitoringReport[],
  periodStart: string,
  periodEnd: string,
): VerraMonitoringReport[] {
  return reports.filter(
    (report) =>
      report.verification_status === 'VERIFIED' &&
      report.reporting_period_start >= periodStart &&
      report.reporting_period_end <= periodEnd,
  );
}

/**
 * Fetch a single page of monitoring reports with exponential-backoff retry for
 * transient errors (HTTP 429 or 5xx).  Returns the raw response body on success.
 *
 * @param url     Absolute URL to fetch.
 * @param http    Injected HttpClient.
 * @param source  Human-readable label for error messages.
 */
async function fetchReportPage(
  url: string,
  http: HttpClient,
  source: string,
): Promise<z.infer<typeof VerraReportListSchema>> {
  const MAX_ATTEMPTS = 3;
  const BASE_DELAY_MS = 500;

  let lastError: unknown;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const response = await http.get<unknown>(url);

    if (response.status === 429 || (response.status >= 500 && response.status < 600)) {
      lastError = new VerraAdapterError(
        `Verra registry returned status ${response.status} fetching ${source} (attempt ${attempt}/${MAX_ATTEMPTS})`,
      );
      if (attempt < MAX_ATTEMPTS) {
        const delayMs = BASE_DELAY_MS * 2 ** (attempt - 1); // 500ms, 1000ms
        await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
        continue;
      }
      throw lastError;
    }

    if (response.status < 200 || response.status >= 300) {
      throw new VerraAdapterError(
        `Verra registry returned status ${response.status} fetching ${source}`,
      );
    }

    try {
      return VerraReportListSchema.parse(response.data);
    } catch (error) {
      if (error instanceof z.ZodError) {
        throw new VerraSchemaError(source, error.issues);
      }
      throw error;
    }
  }

  // Should be unreachable, but satisfies TypeScript's flow analysis.
  throw lastError;
}

/**
 * Follow `next_page_url` links, accumulating all monitoring reports across
 * every page.  Stops when `next_page_url` is absent, when the URL equals the
 * page we just fetched (self-referential link guard), or when `maxPages` is
 * exceeded.
 */
async function fetchAllReportPages(
  firstUrl: string,
  http: HttpClient,
  projectId: string,
  maxPages: number,
): Promise<VerraMonitoringReport[]> {
  const allReports: VerraMonitoringReport[] = [];
  let url: string | undefined = firstUrl;
  let pagesFetched = 0;

  while (url !== undefined) {
    if (pagesFetched >= maxPages) {
      console.warn(
        `[verra-adapter] MAX_PAGES (${maxPages}) reached for project ${projectId} — ` +
          `aborting pagination. Some reports may be missing.`,
      );
      break;
    }

    const currentUrl: string = url;
    const page = await fetchReportPage(currentUrl, http, `monitoring-reports page ${pagesFetched + 1}`);
    allReports.push(...page.reports);
    pagesFetched++;

    // Guard against a server that echoes the same URL back.
    if (page.next_page_url && page.next_page_url !== currentUrl) {
      url = page.next_page_url;
    } else {
      url = undefined;
    }
  }

  return allReports;
}

/**
 * Poll a Verra-compatible registry for the verified project report(s)
 * covering `periodStart`..`periodEnd` and produce an `OracleReport`.
 *
 * Paginates automatically via the `next_page_url` field in each response,
 * accumulating reports from every page before filtering.  A `MAX_PAGES` cap
 * (default 100, configurable via `options.maxPages`) prevents runaway
 * pagination caused by a misbehaving server.  Each page request is retried up
 * to 3 times with exponential backoff on HTTP 429 / 5xx responses, so a
 * transient error on an intermediate page does not discard already-fetched
 * results.
 *
 * Upstream responses are validated against `VerraProjectSchema` /
 * `VerraReportListSchema` before any report is produced. Throws
 * `VerraNotFoundError`, `VerraSchemaError`, or `VerraNoVerifiedReportsError`
 * on the corresponding failure paths.
 */
export async function pollVerraProject(
  projectId: string,
  period: { periodStart: string; periodEnd: string },
  options: VerraAdapterOptions = {},
): Promise<ReturnType<typeof buildOracleReport>> {
  const baseUrl = (options.baseUrl || DEFAULT_REGISTRY_URL).replace(/\/$/, '');
  const http = options.http ?? createAxiosHttpClient(options.timeoutMs);
  const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;
  const { periodStart, periodEnd } = period;

  const project = await fetchVerraProject(projectId, { baseUrl, http });

  const firstUrl = `${baseUrl}/projects/${projectId}/monitoring-reports?verified=true&start=${periodStart}&end=${periodEnd}`;
  const allReports = await fetchAllReportPages(firstUrl, http, projectId, maxPages);

  const verified = filterVerifiedReports(allReports, periodStart, periodEnd);
  if (verified.length === 0) {
    throw new VerraNoVerifiedReportsError(projectId, periodStart, periodEnd);
  }

  const carbonSequestered = verified.reduce(
    (sum, report) => sum + report.carbon_sequestered_kg,
    0,
  );

  return buildOracleReport({
    project_id: projectId,
    provider: 'VerraRegistry',
    methodology: project.methodologies[0] || METHODOLOGY.VERRA_VCS,
    period_start: periodStart,
    period_end: periodEnd,
    carbon_sequestered: carbonSequestered,
    confidence: 0.95,
    evidence: {
      verra_report_ids: verified.map((report) => report.report_id),
      credits_issued: verified.reduce((sum, report) => sum + report.credits_issued, 0),
    },
  });
}

/**
 * Fetch and validate a single Verra project record.
 */
export async function fetchVerraProject(
  projectId: string,
  options: VerraAdapterOptions = {},
): Promise<VerraProject> {
  const baseUrl = (options.baseUrl || DEFAULT_REGISTRY_URL).replace(/\/$/, '');
  const http = options.http ?? createAxiosHttpClient(options.timeoutMs);

  const response = await http.get<unknown>(`${baseUrl}/projects/${projectId}`);
  if (response.status === 404) {
    throw new VerraNotFoundError(projectId);
  }
  if (response.status < 200 || response.status >= 300) {
    throw new VerraAdapterError(
      `Verra registry returned status ${response.status} for project ${projectId}`,
    );
  }

  try {
    return VerraProjectSchema.parse(response.data);
  } catch (error) {
    if (error instanceof z.ZodError) {
      throw new VerraSchemaError(`project ${projectId}`, error.issues);
    }
    throw error;
  }
}

/**
 * True when at least one VERIFIED monitoring report exists for the project in
 * the given period.
 */
export async function verifyVerraReport(
  projectId: string,
  periodStart: string,
  periodEnd: string,
  options: VerraAdapterOptions = {},
): Promise<boolean> {
  const baseUrl = (options.baseUrl || DEFAULT_REGISTRY_URL).replace(/\/$/, '');
  const http = options.http ?? createAxiosHttpClient(options.timeoutMs);

  try {
    const firstUrl = `${baseUrl}/projects/${projectId}/monitoring-reports?verified=true&start=${periodStart}&end=${periodEnd}`;
    const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;
    const allReports = await fetchAllReportPages(firstUrl, http, projectId, maxPages);
    return filterVerifiedReports(allReports, periodStart, periodEnd).length > 0;
  } catch (error) {
    if (error instanceof z.ZodError) {
      throw new VerraSchemaError('monitoring-reports', error.issues);
    }
    return false;
  }
}
