/**
 * Pure SQL builders for the "rank the top N agencies" passes that precede the
 * rollup-backed panel queries on /lab.
 *
 * These exist as standalone builders, rather than inline template strings in
 * useDuckDBService, so they can be unit-tested. Two of these ranking passes
 * were separately found still scanning the ~55 MB documents.parquet after the
 * panels they feed had already migrated to rollups — one of them producing
 * badly wrong results (see git history for LifecyclePanel). The tests beside
 * this file assert each builder reads its rollup and never documents.parquet,
 * so a third instance of that drift fails CI instead of shipping.
 */
import { sqlStr } from './sql';

/** Reconstruct the first-of-month DATE from the rollup's integer year/month. */
const MONTH_DATE = `make_date(CAST(year AS INTEGER), CAST(month AS INTEGER), 1)`;

/** Clamp a caller-supplied LIMIT to a positive integer. */
function safeLimit(limit: number): number {
  return Math.max(1, Math.floor(limit));
}

/**
 * Agencies with the most completed Proposed→Rule pairs, highest first.
 *
 * Reads `rulemaking_lifecycles` (kind = 'pair'), which already applies the
 * `final_date >= proposed_date` guard, so counts are per rulemaking rather
 * than per document-pair combination.
 */
export function buildTopRulemakingAgenciesQuery(baseUrl: string, limit: number): string {
  return `
    SELECT agency_code, COUNT(*) AS n
    FROM read_parquet('${baseUrl}/rulemaking_lifecycles.parquet')
    WHERE kind = 'pair' AND agency_code IS NOT NULL
    GROUP BY agency_code
    ORDER BY n DESC
    LIMIT ${safeLimit(limit)}
  `;
}

/**
 * Agencies posting the most documents of the given types since `since`,
 * highest first. Backs the /lab activity small-multiples pool.
 *
 * Reads `agency_monthly_volume` (~110 KB) rather than documents.parquet
 * (~55 MB). The rollup buckets by year/month, so `since` MUST be a
 * first-of-month date for the boundary to be exact — every caller derives it
 * that way. Within the trailing partial month the rollup can lag
 * documents.parquet by whatever arrived between the two files' publication,
 * which cannot move a rank at multi-year scale.
 */
export function buildTopAgenciesByDocumentTypeQuery(
  baseUrl: string,
  documentTypes: string[],
  since: string,
  limit: number,
): string {
  const typesIn = documentTypes.map(t => `'${sqlStr(t)}'`).join(',');
  return `
    SELECT agency_code, SUM(document_count) AS n
    FROM read_parquet('${baseUrl}/agency_monthly_volume.parquet')
    WHERE document_type IN (${typesIn})
      AND ${MONTH_DATE} >= DATE '${sqlStr(since)}'
      AND agency_code IS NOT NULL
    GROUP BY agency_code
    ORDER BY n DESC
    LIMIT ${safeLimit(limit)}
  `;
}
