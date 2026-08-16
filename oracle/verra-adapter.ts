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

export interface VerraAdapterOptions {
  baseUrl?: string;
  http?: HttpClient;
  timeoutMs?: number;
  /** Maximum pages to fetch before aborting (default: 100). */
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

export class VerraMaxPagesExceededError extends VerraAdapterError {
  constructor(projectId: string, maxPages: number) {
    super(
      `Verra pagination for project ${projectId} exceeded MAX_PAGES limit (${maxPages}). Aborting to prevent runaway pagination.`,
    );
    this.name = 'VerraMaxPagesExceededError';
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

/** Maximum number of retry attempts for a single page request. */
const MAX_RETRY_ATTEMPTS = 3;
/** Initial backoff delay in milliseconds (doubles on each retry). */
const INITIAL_BACKOFF_MS = 500;

/**
 * Wait for `ms` milliseconds. Extracted for testability.
 * @internal
 */
export const _sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Fetch a single page of monitoring reports with exponential retry-with-backoff
 * on transient errors (5xx, 429).
 *
 * @throws {VerraSchemaError} if the response body violates the schema.
 * @throws {VerraAdapterError} if all retry attempts are exhausted.
 */
async function fetchReportPage(
  url: string,
  http: HttpClient,
): Promise<z.infer<typeof VerraReportListSchema>> {
  let lastError: Error | undefined;
  let backoffMs = INITIAL_BACKOFF_MS;

  for (let attempt = 1; attempt <= MAX_RETRY_ATTEMPTS; attempt++) {
    const response = await http.get<unknown>(url);

    const isTransient = response.status === 429 || (response.status >= 500 && response.status < 600);
    if (!isTransient && (response.status < 200 || response.status >= 300)) {
      throw new VerraAdapterError(
        `Verra registry returned status ${response.status} for monitoring reports page`,
      );
    }

    if (isTransient) {
      lastError = new VerraAdapterError(
        `Verra registry returned transient status ${response.status} (attempt ${attempt}/${MAX_RETRY_ATTEMPTS})`,
      );
      if (attempt < MAX_RETRY_ATTEMPTS) {
        await _sleep(backoffMs);
        backoffMs *= 2;
        continue;
      }
      throw lastError;
    }

    try {
      return VerraReportListSchema.parse(response.data);
    } catch (error) {
      if (error instanceof z.ZodError) {
        throw new VerraSchemaError('monitoring-reports', error.issues);
      }
      throw error;
    }
  }

  // Should be unreachable — all paths above either return or throw.
  throw lastError ?? new VerraAdapterError('Unexpected error fetching report page');
}

/**
 * Poll a Verra-compatible registry for the verified project report(s)
 * covering `periodStart`..`periodEnd` and produce an `OracleReport`.
 *
 * Automatically follows `next_page_url` across all pages of monitoring
 * reports, with:
 * - Retry-with-backoff (up to 3 attempts, 500 ms / 1 s / 2 s) per page on
 *   transient errors (5xx, 429). Already-fetched pages are preserved.
 * - Infinite-loop protection: aborts if `next_page_url` equals the URL just
 *   fetched.
 * - `maxPages` safeguard (default 100): logs a warning and throws
 *   `VerraMaxPagesExceededError` if exceeded.
 *
 * Upstream responses are validated against `VerraProjectSchema` /
 * `VerraReportListSchema` before any report is produced. Throws
 * `VerraNotFoundError`, `VerraSchemaError`, `VerraNoVerifiedReportsError`, or
 * `VerraMaxPagesExceededError` on the corresponding failure paths.
 */
export async function pollVerraProject(
  projectId: string,
  period: { periodStart: string; periodEnd: string },
  options: VerraAdapterOptions = {},
): Promise<ReturnType<typeof buildOracleReport>> {
  const baseUrl = (options.baseUrl || DEFAULT_REGISTRY_URL).replace(/\/$/, '');
  const http = options.http ?? createAxiosHttpClient(options.timeoutMs);
  const maxPages = options.maxPages ?? 100;
  const { periodStart, periodEnd } = period;

  const project = await fetchVerraProject(projectId, { baseUrl, http });

  const firstPageUrl = `${baseUrl}/projects/${projectId}/monitoring-reports?verified=true&start=${periodStart}&end=${periodEnd}`;
  const allReports: z.infer<typeof VerraReportListSchema>['reports'] = [];

  let nextUrl: string | null = firstPageUrl;
  let pagesFetched = 0;

  while (nextUrl !== null) {
    if (pagesFetched >= maxPages) {
      console.warn(
        `[verra-adapter] MAX_PAGES (${maxPages}) exceeded for project ${projectId}. Aborting pagination.`,
      );
      throw new VerraMaxPagesExceededError(projectId, maxPages);
    }

    const currentUrl: string = nextUrl;
    const page = await fetchReportPage(currentUrl, http);
    pagesFetched++;

    allReports.push(...page.reports);

    const candidateNextUrl = page.next_page_url ?? null;

    // Infinite-loop guard: stop if next_page_url points back to the current page.
    if (candidateNextUrl !== null && candidateNextUrl === currentUrl) {
      console.warn(
        `[verra-adapter] next_page_url points to the same URL (${currentUrl}). Stopping pagination to prevent infinite loop.`,
      );
      break;
    }

    nextUrl = candidateNextUrl;
  }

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
    const response = await http.get<unknown>(
      `${baseUrl}/projects/${projectId}/monitoring-reports?verified=true&start=${periodStart}&end=${periodEnd}`,
    );
    const parsed = VerraReportListSchema.parse(response.data);
    return filterVerifiedReports(parsed.reports, periodStart, periodEnd).length > 0;
  } catch (error) {
    if (error instanceof z.ZodError) {
      throw new VerraSchemaError('monitoring-reports', error.issues);
    }
    return false;
  }
}
