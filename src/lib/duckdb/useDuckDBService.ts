"use client";

import { useCallback, useRef } from "react";
import { useDuckDB, R2_BASE_URL } from "./context";
import {
  buildTopAgenciesByDocumentTypeQuery,
  buildTopRulemakingAgenciesQuery,
} from "./rankingQueries";
import { RegulationsDataTypes } from "@/lib/db/models";
import { TOPIC_MAPPINGS, type TopicKey } from "@/lib/feedFilters";
import type { FederalRegisterDoc, FRFilters } from "@/lib/fr/types";
import { stripQuotes } from "@/lib/utils/fieldFormat";
import { sqlStr } from "./sql";
import { ROLLUP_CACHE, DETAIL_CACHE, LIST_CACHE } from "./cachePresets";
import {
  sqlDisplayClean,
  sqlStripContacts,
  sqlSkeletonFinal,
  sqlTokenSetKey,
} from "@/lib/text/normalize";

/** Default row limit to prevent OOM in the browser */
const DEFAULT_LIMIT = 1000;

/**
 * Build a read_parquet() reference for a given data type.
 * For comments, uses the flat comments.parquet (best for full scans).
 * For agency-scoped comment queries, use commentsForAgency() instead.
 */
const parquetRef = (dataType: RegulationsDataTypes) => {
  return `read_parquet('${R2_BASE_URL}/${dataType}.parquet')`;
};

/**
 * Build a read_parquet() reference for the comments index.
 * Maps each partition (agency/docket/year/month) to its row count.
 */
const commentsIndexRef = () => {
  return `read_parquet('${R2_BASE_URL}/comments_index.parquet')`;
};

/**
 * Build a read_parquet() reference for the pre-computed feed summary.
 * Contains dockets with pre-joined comment_count and comment_end_date.
 */
const feedSummaryRef = () => {
  return `read_parquet('${R2_BASE_URL}/feed_summary.parquet')`;
};

/**
 * Build a read_parquet() reference for the pre-computed per-agency monthly
 * document-volume rollup (columns: agency_code, year, month, document_type,
 * document_count). Replaces full scans of the ~57 MB documents.parquet for the
 * Agencies directory sparklines and the /lab activity small-multiples. Rows are
 * already grouped by (agency_code, year, month, document_type), so callers
 * SUM(document_count) to collapse across types.
 */
const agencyMonthlyVolumeRef = () => {
  return `read_parquet('${R2_BASE_URL}/agency_monthly_volume.parquet')`;
};

/**
 * Reconstruct the first-of-month DATE from the rollup's integer year/month
 * columns, for filtering and formatting (EXTRACT wrote them as BIGINT).
 */
const rollupMonthDate = () =>
  `make_date(CAST(year AS INTEGER), CAST(month AS INTEGER), 1)`;

/**
 * Pre-computed rulemaking lifecycles (kind='pair' completed Proposed→Rule with
 * `days`; kind='stuck' unmatched proposals). Replaces the multi-CTE self-join
 * over documents.parquet on the agency profile / lab panels.
 */
const rulemakingLifecyclesRef = () =>
  `read_parquet('${R2_BASE_URL}/rulemaking_lifecycles.parquet')`;

/**
 * Pre-computed per-agency document-output spike (agency_code, recent_30d,
 * baseline, ratio). Replaces the documents.parquet scan behind the feed's
 * 'spike' discovery signal.
 */
const discoverySignalsRef = () =>
  `read_parquet('${R2_BASE_URL}/discovery_signals.parquet')`;

/**
 * Pre-computed Federal Register ↔ docket link table (docket_ids_json exploded to
 * one row per docket_id, carrying the FR display columns, sorted by docket_id).
 * Replaces the `docket_ids_json LIKE '%"id"%'` full-scan on the docket page.
 */
const frDocketLinksRef = () =>
  `read_parquet('${R2_BASE_URL}/fr_docket_links.parquet')`;

/**
 * Pre-computed per-agency dimension rollup (agency_code, docket_count,
 * document_count, comment_count) — one row per agency. Replaces the ad-hoc
 * COUNT(*) scans of dockets.parquet + documents.parquet + the comments_index
 * SUM that the agency directory / masthead used to fan out for every agency.
 */
const agencyStatsRef = () =>
  `read_parquet('${R2_BASE_URL}/agency_stats.parquet')`;

/**
 * Build a read_parquet() reference for the per-agency comments mirror
 * (comments/agency/agency_code={A}/part-0.parquet) — the fresh, canonical
 * comment read surface, republished daily from the Iceberg catalog. Carries the
 * FULL comment schema: submitter fields (first_name, last_name, organization,
 * category) and text_content (extracted attachment text). Sorted by docket_id
 * and written with small (20k) row groups, so `WHERE docket_id = ?` prunes to a
 * few row groups — cheap enough for the interactive paginated feed, not just
 * one-shot exports. `hive_partitioning=true` recovers the agency_code column
 * from the directory name (partition_comments drops it from the file body).
 */
const commentsMirrorRef = (agencyCode: string) =>
  `read_parquet('${R2_BASE_URL}/comments/agency/agency_code=${agencyCode}/part-0.parquet', hive_partitioning=true)`;

type FeedFilterOpts = {
  agencyCode?: string;
  sortBy?: 'recent' | 'popular' | 'open' | 'closed';
  dateRange?: '7d' | '30d' | '90d' | '365d';
  docketType?: 'rule' | 'nonrule' | 'other';
  topic?: Exclude<TopicKey, ''>;
};

/**
 * Build the shared WHERE clause for the feed (list + count). Kept in one place
 * so the result count can never drift from the rows the same filters return.
 * Mirrors the sort-dependent date column + open/closed window conditions; the
 * ORDER BY itself is the caller's concern (it doesn't affect membership).
 */
function buildFeedWhereClause(opts: FeedFilterOpts): string {
  const { agencyCode, sortBy = 'recent', dateRange, docketType, topic } = opts;
  const conditions: string[] = [];

  const upperAgency = agencyCode?.toUpperCase();
  if (upperAgency) conditions.push(`agency_code = '${sqlStr(upperAgency)}'`);

  if (docketType === 'rule') {
    conditions.push(`docket_type = 'Rulemaking'`);
  } else if (docketType === 'nonrule') {
    conditions.push(`docket_type = 'Nonrulemaking'`);
  } else if (docketType === 'other') {
    conditions.push(`(docket_type NOT IN ('Rulemaking','Nonrulemaking') OR docket_type IS NULL)`);
  }

  if (topic && TOPIC_MAPPINGS[topic]) {
    const def = TOPIC_MAPPINGS[topic];
    const agencyList = def.agencies.map(a => `'${a.toUpperCase()}'`).join(',');
    const keywordClauses = def.keywords
      .map(k => k.replace(/'/g, "''"))
      .flatMap(k => [`title ILIKE '%${k}%'`, `abstract ILIKE '%${k}%'`])
      .join(' OR ');
    conditions.push(`(agency_code IN (${agencyList}) OR (${keywordClauses}))`);
  }

  const dateMap: Record<string, number> = { '7d': 7, '30d': 30, '90d': 90, '365d': 365 };
  const dateDays = dateRange ? dateMap[dateRange] : undefined;
  if (dateDays) {
    const dateCol = (sortBy === 'open' || sortBy === 'closed')
      ? 'comment_end_date'
      : 'COALESCE(date_created, modify_date)';
    conditions.push(`TRY_CAST(${dateCol} AS TIMESTAMP) >= CAST(NOW() AS TIMESTAMP) - INTERVAL '${dateDays}' DAY`);
  }

  if (sortBy === 'open') {
    conditions.push(sqlCommentWindowOpen(true));
  } else if (sortBy === 'closed') {
    conditions.push(sqlCommentWindowOpen(false));
  }

  return conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
}

/**
 * Build a read_parquet() reference for federal_register.parquet.
 * Sourced from federalregister.gov/api/v1, ~793K rows.
 */
const federalRegisterRef = () => {
  return `read_parquet('${R2_BASE_URL}/federal_register.parquet')`;
};

/**
 * Normalize one row from federal_register.parquet into the camel-cased
 * FederalRegisterDoc view used across components. The DuckDB query is expected
 * to alias docket_ids_json into a parsed VARCHAR[] called `docket_ids`.
 */
function normalizeFRRow(row: Record<string, unknown>): FederalRegisterDoc {
  const rawDocketIds = row.docket_ids;
  let docketIds: string[] = [];
  if (Array.isArray(rawDocketIds)) {
    docketIds = rawDocketIds.map((d) => stripQuotes(d)).filter(Boolean);
  }
  return {
    documentNumber: stripQuotes(row.document_number),
    title: stripQuotes(row.title),
    abstract: stripQuotes(row.abstract),
    documentType: stripQuotes(row.document_type),
    subtype: stripQuotes(row.subtype),
    publicationDate: stripQuotes(row.publication_date),
    effectiveOn: row.effective_on ? stripQuotes(row.effective_on) : null,
    commentsCloseOn: row.comments_close_on ? stripQuotes(row.comments_close_on) : null,
    signingDate: row.signing_date ? stripQuotes(row.signing_date) : null,
    agencySlugs: stripQuotes(row.agency_slugs),
    docketIds,
    htmlUrl: stripQuotes(row.html_url),
    pdfUrl: stripQuotes(row.pdf_url),
    executiveOrderNumber: row.executive_order_number
      ? stripQuotes(row.executive_order_number)
      : null,
  };
}

/**
 * Common SELECT clause for FR queries — projects the parquet columns we need
 * and parses docket_ids_json into a typed array on the DuckDB side so the
 * normalizer doesn't have to JSON.parse on the main thread.
 */
const FR_SELECT_COLS = `
  document_number,
  title,
  abstract,
  document_type,
  subtype,
  publication_date,
  effective_on,
  comments_close_on,
  signing_date,
  agency_slugs,
  CAST(json_extract(docket_ids_json, '$') AS VARCHAR[]) AS docket_ids,
  html_url,
  pdf_url,
  executive_order_number
`;


/**
 * Display/analysis body for a comment. Falls back to the extracted attachment
 * text (`text_content`) when the submitted body is empty or a bare
 * "See attached file(s)" placeholder, so attachment-only comments show real
 * content instead of a stub. Falls back to the original value when there is no
 * text_content. Only valid against the per-agency mirror (the deep layout has
 * no text_content column).
 */
function sqlCommentBody(bodyCol = 'comment', textCol = 'text_content'): string {
  return `CASE
    WHEN ${bodyCol} IS NULL OR TRIM(${bodyCol}) = ''
         OR LOWER(TRIM(${bodyCol})) LIKE 'see attached%'
    THEN COALESCE(NULLIF(TRIM(${textCol}), ''), ${bodyCol})
    ELSE ${bodyCol}
  END`;
}

/**
 * Whether a docket's comment window is open (`true`) or already closed
 * (`false`) as a SQL boolean expression. `CAST(NOW() AS TIMESTAMP)` is required
 * because DuckDB-WASM has no TIMESTAMPTZ ± INTERVAL operator.
 */
function sqlCommentWindowOpen(open: boolean): string {
  return `TRY_CAST(comment_end_date AS TIMESTAMP) ${open ? '>' : '<'} CAST(NOW() AS TIMESTAMP)`;
}

/**
 * Hook that provides data fetching via DuckDB-WASM + Parquet on R2.
 */

export function useDuckDBService() {
  const { runQuery, runCachedQuery, isReady } = useDuckDB();

  /** Cache agency list to avoid re-fetching dockets.parquet just for DISTINCT agency_code */
  const agencyCache = useRef<string[] | null>(null);

  /**
   * Resolve the read_parquet() source for a docket's (or an agency's) comments.
   *
   * Comments are served from the per-agency mirror (commentsMirrorRef) — the
   * fresh, full-schema surface republished from the Iceberg catalog. The old
   * deep per-docket-month layout is no longer written by the ETL, so reading it
   * served stale data. The comments index is still the cheap way to (a) confirm
   * a docket/agency actually has comments and (b) get its authoritative
   * agency_code (the mirror is partitioned by agency_code, which may differ from
   * the docket_id prefix). Callers filter the returned source with
   * `WHERE docket_id = ?`. Returns null when there are no comments.
   */
  const buildCommentsSource = useCallback(
    async (agencyCode: string, docketId?: string): Promise<string | null> => {
      // Prefer resolving by docket_id (authoritative agency_code); fall back to
      // the agency for whole-agency reads.
      const where = docketId
        ? `docket_id = '${sqlStr(docketId)}'`
        : `agency_code = '${sqlStr(agencyCode)}'`;

      // Cached: the same docket's source is resolved by the Overview tab, the
      // Comments tab, and the volume queries — one index read serves all.
      const rows = await runCachedQuery<{ agency_code: string }>(
        `SELECT DISTINCT agency_code FROM ${commentsIndexRef()} WHERE ${where}`,
        DETAIL_CACHE
      );
      const agency = rows[0]?.agency_code ? stripQuotes(rows[0].agency_code) : null;
      if (!agency) return null;

      return commentsMirrorRef(agency);
    },
    [runCachedQuery]
  );

  /**
   * Get data with filters and pagination.
   * Enforces a default LIMIT to prevent large result sets from OOM.
   */
  const getData = useCallback(
    async (
      dataType: RegulationsDataTypes,
      agencyCode: string,
      docketId?: string,
      _maxCacheAgeHours = Infinity,
      limit?: number,
      offset?: number
    ): Promise<any[]> => {
      if (!isReady) throw new Error("DuckDB not ready");

      const conditions: string[] = [];
      const upperAgency = agencyCode?.toUpperCase();
      if (upperAgency) {
        conditions.push(`agency_code = '${sqlStr(upperAgency)}'`);
      }
      if (docketId) {
        conditions.push(`docket_id = '${sqlStr(docketId.toUpperCase())}'`);
      }

      const whereClause =
        conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
      const effectiveLimit = limit ?? DEFAULT_LIMIT;

      // For comments, use the partition index to find the right files
      let source: string;
      if (dataType === 'comments' && upperAgency) {
        const commentsSource = await buildCommentsSource(upperAgency, docketId?.toUpperCase());
        if (!commentsSource) return [];
        source = commentsSource;
      } else {
        source = parquetRef(dataType);
      }

      const cols = dataType === 'dockets'
        ? 'docket_id, agency_code, title, abstract, docket_type, modify_date'
        : '*';

      let query = `SELECT ${cols} FROM ${source} ${whereClause} LIMIT ${effectiveLimit}`;
      if (offset !== undefined) query += ` OFFSET ${offset}`;

      return runQuery(query);
    },
    [runQuery, isReady, buildCommentsSource]
  );

  /**
   * Get count of records (never materializes rows).
   */
  const getDataCount = useCallback(
    async (
      dataType: RegulationsDataTypes,
      agencyCode: string,
      docketId?: string
    ): Promise<number> => {
      if (!isReady) throw new Error("DuckDB not ready");

      const upperAgency = agencyCode?.toUpperCase();

      // For comments, use the index for fast counts without reading data files
      if (dataType === 'comments' && upperAgency) {
        const conditions = [`agency_code = '${sqlStr(upperAgency)}'`];
        if (docketId) conditions.push(`docket_id = '${sqlStr(docketId.toUpperCase())}'`);
        const query = `SELECT COALESCE(CAST(SUM(row_count) AS BIGINT), 0) as count FROM ${commentsIndexRef()} WHERE ${conditions.join(' AND ')}`;
        const result = await runQuery<{ count: number }>(query);
        return Number(result[0]?.count ?? 0);
      }

      const conditions: string[] = [];
      if (upperAgency) {
        conditions.push(`agency_code = '${sqlStr(upperAgency)}'`);
      }
      if (docketId) {
        conditions.push(`docket_id = '${sqlStr(docketId.toUpperCase())}'`);
      }

      const whereClause =
        conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

      const query = `SELECT COUNT(*) as count FROM ${parquetRef(dataType)} ${whereClause}`;
      const result = await runQuery<{ count: number }>(query);
      return Number(result[0]?.count ?? 0);
    },
    [runQuery, isReady]
  );

  /**
   * Get list of agencies.
   */
  const getAgencies = useCallback(async (): Promise<string[]> => {
    if (!isReady) throw new Error("DuckDB not ready");

    // Return cached list if available (populated by getRecentDocketsWithCounts)
    if (agencyCache.current) return agencyCache.current;

    const query = `SELECT DISTINCT agency_code FROM ${parquetRef("dockets" as RegulationsDataTypes)} ORDER BY agency_code`;
    const result = await runQuery<{ agency_code: string }>(query);
    agencyCache.current = result.map((r) => r.agency_code);
    return agencyCache.current;
  }, [runQuery, isReady]);

  /**
   * Get list of dockets for an agency.
   */
  const getDockets = useCallback(
    async (agencyCode: string): Promise<string[]> => {
      if (!isReady) throw new Error("DuckDB not ready");

      const query = `SELECT DISTINCT docket_id FROM ${parquetRef("dockets" as RegulationsDataTypes)} WHERE agency_code = '${sqlStr(agencyCode.toUpperCase())}' ORDER BY docket_id DESC`;
      const result = await runQuery<{ docket_id: string }>(query);
      return result.map((r) => r.docket_id);
    },
    [runQuery, isReady]
  );

  /**
   * Get a single docket by its ID.
   */
  const getDocketById = useCallback(
    async (docketId: string): Promise<Record<string, any> | null> => {
      if (!isReady) throw new Error("DuckDB not ready");

      const query = `SELECT * FROM ${parquetRef("dockets" as RegulationsDataTypes)} WHERE docket_id = '${sqlStr(docketId)}' LIMIT 1`;
      // Cached: dockets.parquet (~14MB) is unsorted by docket_id, so this is a
      // near-full scan — don't re-pay it on tab switches and back-navigation.
      const results = await runCachedQuery<Record<string, any>>(query, DETAIL_CACHE);
      return results[0] || null;
    },
    [runCachedQuery, isReady]
  );

  /**
   * Get recent dockets with comment counts.
   * Uses pre-computed feed_summary.parquet — no JOINs needed.
   */
  const getRecentDocketsWithCounts = useCallback(
    async (
      limit: number = 20,
      offset: number = 0,
      agencyCode?: string,
      sortBy: 'recent' | 'popular' | 'open' | 'closed' = 'recent',
      dateRange?: '7d' | '30d' | '90d' | '365d',
      docketType?: 'rule' | 'nonrule' | 'other',
      topic?: Exclude<TopicKey, ''>
    ): Promise<{ dockets: any[]; commentCounts: Record<string, number> }> => {
      if (!isReady) throw new Error("DuckDB not ready");

      const source = feedSummaryRef();

      // Membership conditions are shared with getFeedCount (buildFeedWhereClause)
      // so the header count can't drift from the rows these filters return.
      const whereClause = buildFeedWhereClause({ agencyCode, sortBy, dateRange, docketType, topic });

      // Sort order is list-only — it doesn't affect which rows match.
      let orderClause: string;
      if (sortBy === 'popular') {
        orderClause = 'ORDER BY comment_count DESC, modify_date DESC';
      } else if (sortBy === 'open') {
        orderClause = 'ORDER BY comment_end_date ASC';
      } else if (sortBy === 'closed') {
        orderClause = 'ORDER BY comment_end_date DESC';
      } else {
        orderClause = 'ORDER BY modify_date DESC';
      }

      const query = `
        SELECT docket_id, agency_code, title, abstract, docket_type, modify_date,
               date_created, comment_count, comment_end_date
        FROM ${source}
        ${whereClause}
        ${orderClause}
        LIMIT ${limit} OFFSET ${offset}
      `;

      // The default first page (no filters, recent sort) is identical for
      // every visitor and NOW()-free — persist it so reloads and return
      // visits skip the ~14MB feed_summary scan entirely. Filtered/paginated
      // variants cache in-memory only (each distinct SQL keys its own entry).
      const isDefaultShape =
        !agencyCode && sortBy === 'recent' && !dateRange && !docketType && !topic && offset === 0;
      const rows = await runCachedQuery<any>(query, isDefaultShape ? ROLLUP_CACHE : LIST_CACHE);

      const commentCounts: Record<string, number> = {};
      const dockets = rows.map((row: any) => {
        const id = String(row.docket_id).toUpperCase();
        commentCounts[id] = Number(row.comment_count || 0);
        return row;
      });

      return { dockets, commentCounts };
    },
    [runCachedQuery, isReady]
  );

  /**
   * Total docket count for the current feed filters. Uses the same WHERE clause
   * as getRecentDocketsWithCounts so the header count matches the river exactly.
   * Lets the feed header reflect "N dockets" and update as filters narrow.
   */
  const getFeedCount = useCallback(
    async (opts: FeedFilterOpts = {}): Promise<number> => {
      if (!isReady) throw new Error("DuckDB not ready");
      const whereClause = buildFeedWhereClause(opts);
      const query = `SELECT COUNT(*) AS count FROM ${feedSummaryRef()} ${whereClause}`;
      // Same policy as getRecentDocketsWithCounts: persist the shared default
      // count, in-memory for filtered variants.
      const isDefaultShape =
        !opts.agencyCode && (opts.sortBy ?? 'recent') === 'recent' &&
        !opts.dateRange && !opts.docketType && !opts.topic;
      const rows = await runCachedQuery<{ count: number }>(
        query,
        isDefaultShape ? ROLLUP_CACHE : LIST_CACHE
      );
      return Number(rows[0]?.count ?? 0);
    },
    [runCachedQuery, isReady]
  );

  /**
   * Get comments for a specific docket, from the per-agency comments mirror.
   *
   * Projects the submitter fields (first_name, last_name, organization,
   * category) that ThreadedComments renders as the author line + Organization
   * badge, and resolves the display body through sqlCommentBody so
   * attachment-only "See attached file(s)" comments show their extracted text.
   * attachments_json drives the attachment chips.
   */
  const getCommentsForDocket = useCallback(
    async (
      docketId: string,
      limit: number = 10,
      offset: number = 0,
      sortBy: 'recent' | 'oldest' = 'recent',
      modifyDate?: string
    ): Promise<any[]> => {
      if (!isReady) throw new Error("DuckDB not ready");

      const cleanId = docketId.replace(/^"|"$/g, '').toUpperCase();
      const agency = cleanId.split('-')[0];
      const commentsSource = await buildCommentsSource(agency, cleanId);
      if (!commentsSource) return [];

      const orderClause = sortBy === 'oldest'
        ? 'ORDER BY posted_date ASC'
        : 'ORDER BY posted_date DESC';

      const query = `SELECT comment_id, docket_id, agency_code, title,
          ${sqlCommentBody()} AS comment,
          first_name, last_name, organization, category,
          posted_date, modify_date, attachments_json
        FROM ${commentsSource}
        WHERE docket_id = '${sqlStr(cleanId)}'
        ${orderClause} LIMIT ${limit} OFFSET ${offset}`;
      return runQuery(query);
    },
    [runQuery, isReady, buildCommentsSource]
  );

  /**
   * Get documents for a specific docket.
   * Reads from documents.parquet (~80MB) with a docket_id filter. The file is
   * not sorted by docket_id, so this is the docket page's most expensive scan
   * — cached so tab switches and back-navigation don't re-pay it.
   */
  const getDocumentsForDocket = useCallback(
    async (
      docketId: string,
      limit: number = 50
    ): Promise<any[]> => {
      if (!isReady) throw new Error("DuckDB not ready");

      const cleanId = docketId.replace(/^"|"$/g, '').toUpperCase();
      const query = `
        SELECT document_id, title, document_type, posted_date,
               comment_start_date, comment_end_date, file_url
        FROM ${parquetRef("documents" as RegulationsDataTypes)}
        WHERE docket_id = '${sqlStr(cleanId)}'
        ORDER BY posted_date DESC
        LIMIT ${limit}
      `;
      return runCachedQuery(query, DETAIL_CACHE);
    },
    [runCachedQuery, isReady]
  );

  /**
   * Get comment counts for a batch of docket IDs.
   * Groups docket IDs by agency prefix and queries each agency's comment partition.
   */
  /**
   * Get comment counts for a batch of docket IDs.
   * Uses the comments index directly — no need to read actual data files.
   */
  const getCommentCounts = useCallback(
    async (docketIds: string[]): Promise<Record<string, number>> => {
      if (!isReady || docketIds.length === 0) return {};

      const cleanIds = docketIds.map(id => id.replace(/^"|"$/g, '').toUpperCase());
      const inClause = cleanIds.map(id => `'${sqlStr(id)}'`).join(',');

      const rows = await runCachedQuery<{ did: string; cnt: number }>(`
        SELECT docket_id as did, CAST(SUM(row_count) AS BIGINT) as cnt
        FROM ${commentsIndexRef()}
        WHERE docket_id IN (${inClause})
        GROUP BY docket_id
      `, DETAIL_CACHE);

      const result: Record<string, number> = {};
      for (const id of cleanIds) result[id] = 0;
      for (const r of rows) {
        result[r.did] = Number(r.cnt);
      }
      return result;
    },
    [runCachedQuery, isReady]
  );

  /**
   * Get aggregate stats for an agency (docket, document, comment counts).
   * Queries each parquet source separately: dockets, documents, and the agency comment partition.
   */
  /**
   * Get aggregate stats for an agency.
   * Reads a single row from the pre-computed agency_stats rollup instead of
   * fanning out COUNT(*) over dockets.parquet + documents.parquet and a
   * comments_index SUM.
   */
  const getAgencyStats = useCallback(
    async (agencyCode: string): Promise<{ docketCount: number; documentCount: number; commentCount: number }> => {
      if (!isReady) throw new Error("DuckDB not ready");

      const upper = agencyCode.toUpperCase();

      const rows = await runCachedQuery<{ docket_count: number; document_count: number; comment_count: number }>(`
        SELECT docket_count, document_count, comment_count
        FROM ${agencyStatsRef()}
        WHERE agency_code = '${sqlStr(upper)}'
        LIMIT 1
      `, ROLLUP_CACHE);

      return {
        docketCount: Number(rows[0]?.docket_count ?? 0),
        documentCount: Number(rows[0]?.document_count ?? 0),
        commentCount: Number(rows[0]?.comment_count ?? 0),
      };
    },
    [runCachedQuery, isReady]
  );

  /**
   * Get agencies ranked by docket count (most dockets first).
   */
  const getPopularAgencies = useCallback(
    async (limit: number = 4): Promise<{ agency_code: string; docket_count: number }[]> => {
      if (!isReady) throw new Error("DuckDB not ready");

      // Ranked directly off the agency_stats rollup (one row per agency) instead
      // of a GROUP BY over the whole dockets.parquet.
      const rows = await runCachedQuery<{ agency_code: string; docket_count: number }>(
        `SELECT agency_code, docket_count FROM ${agencyStatsRef()} ORDER BY docket_count DESC LIMIT ${limit}`,
        ROLLUP_CACHE
      );
      return rows.map(r => ({ agency_code: stripQuotes(r.agency_code), docket_count: Number(r.docket_count) }));
    },
    [runCachedQuery, isReady]
  );

  /**
   * Get docket + comment counts for all agencies, keyed by code.
   * Both counts come pre-aggregated from the agency_stats rollup (one row per
   * agency) in a single read, instead of a GROUP BY over dockets.parquet plus a
   * GROUP BY over the comments index.
   */
  const getAllAgencyCounts = useCallback(
    async (): Promise<Record<string, { dockets: number; comments: number }>> => {
      if (!isReady) throw new Error("DuckDB not ready");

      const rows = await runCachedQuery<{ agency_code: string; docket_count: number; comment_count: number }>(`
        SELECT agency_code, docket_count, comment_count
        FROM ${agencyStatsRef()}
      `, ROLLUP_CACHE);

      const result: Record<string, { dockets: number; comments: number }> = {};
      for (const r of rows) {
        const code = stripQuotes(r.agency_code);
        if (!code) continue;
        result[code] = { dockets: Number(r.docket_count), comments: Number(r.comment_count) };
      }
      return result;
    },
    [runCachedQuery, isReady]
  );

  /**
   * Get ALL comments for a docket (for export). No pagination, capped at 50k rows.
   *
   * Reads the per-agency comments mirror rather than the deep per-docket-month
   * partitions, so exports carry the FULL comment schema — submitter fields
   * (first_name, last_name, organization, category) and text_content included.
   * A one-shot export tolerates the mirror's row-group-granular read (the deep
   * partitions omit those columns). The agency is resolved from the index so we
   * don't assume the docket_id prefix equals the agency_code partition value.
   */
  const getAllCommentsForDocket = useCallback(
    async (docketId: string): Promise<any[]> => {
      if (!isReady) throw new Error("DuckDB not ready");

      const cleanId = docketId.replace(/^"|"$/g, '').toUpperCase();
      // Same SQL as buildCommentsSource's docket branch — shares its cache key.
      const agencyRows = await runCachedQuery<{ agency_code: string }>(
        `SELECT DISTINCT agency_code FROM ${commentsIndexRef()} WHERE docket_id = '${sqlStr(cleanId)}'`,
        DETAIL_CACHE
      );
      const agency = agencyRows[0]?.agency_code ? stripQuotes(agencyRows[0].agency_code) : null;
      if (!agency) return [];

      const query = `SELECT * FROM ${commentsMirrorRef(agency)} WHERE docket_id = '${sqlStr(cleanId)}' ORDER BY posted_date DESC LIMIT 50000`;
      return runQuery(query);
    },
    [runQuery, runCachedQuery, isReady]
  );

  /**
   * Federal Register: paginated browse with optional filters.
   * Used by the /federal-register page. Reads federal_register.parquet
   * over HTTP range requests via DuckDB-WASM (no client-side index).
   */
  const getRecentFederalRegister = useCallback(
    async (
      limit = 20,
      offset = 0,
      filters: FRFilters = {}
    ): Promise<FederalRegisterDoc[]> => {
      if (!isReady) throw new Error("DuckDB not ready");

      const conditions: string[] = [];
      if (filters.documentType) {
        conditions.push(`document_type = '${sqlStr(filters.documentType)}'`);
      }
      if (filters.agencySlug) {
        // agency_slugs is a comma-joined list — substring match keeps the
        // query simple and pushes down predicates inside DuckDB.
        conditions.push(`agency_slugs LIKE '%${sqlStr(filters.agencySlug)}%'`);
      }
      const dateMap: Record<string, number> = { '7d': 7, '30d': 30, '90d': 90, '365d': 365 };
      if (filters.dateRange && dateMap[filters.dateRange]) {
        const days = dateMap[filters.dateRange];
        conditions.push(
          `TRY_CAST(publication_date AS DATE) >= CAST(NOW() AS DATE) - INTERVAL '${days}' DAY`
        );
      }

      let orderClause: string;
      if (filters.sortBy === 'oldest') {
        orderClause = 'ORDER BY publication_date ASC NULLS LAST';
      } else if (filters.sortBy === 'comment-deadline') {
        // Surface anything still open for comment, soonest deadline first.
        conditions.push(`TRY_CAST(comments_close_on AS DATE) >= CAST(NOW() AS DATE)`);
        orderClause = 'ORDER BY comments_close_on ASC';
      } else {
        orderClause = 'ORDER BY publication_date DESC NULLS LAST';
      }

      const whereClause =
        conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

      const query = `
        SELECT ${FR_SELECT_COLS}
        FROM ${federalRegisterRef()}
        ${whereClause}
        ${orderClause}
        LIMIT ${limit} OFFSET ${offset}
      `;
      // federal_register.parquet is ~140MB — never re-scan it for a repeat
      // page. The default first page (no filters, recent sort) is identical
      // for every visitor and NOW()-free, so it persists across reloads.
      const isDefaultShape =
        offset === 0 && !filters.documentType && !filters.agencySlug &&
        !filters.dateRange && (filters.sortBy ?? 'newest') !== 'comment-deadline';
      const rows = await runCachedQuery<Record<string, unknown>>(
        query,
        isDefaultShape ? ROLLUP_CACHE : LIST_CACHE
      );
      return rows.map(normalizeFRRow);
    },
    [runCachedQuery, isReady]
  );

  /**
   * Federal Register: find publications linked to a specific regulations.gov
   * docket via FR's docket_ids_json field. Used by the RelatedFederalRegister
   * section on the docket detail page.
   *
   * Reads the pre-computed fr_docket_links rollup, which is sorted by docket_id
   * so `WHERE docket_id = ?` prunes row groups instead of scanning the 793K-row
   * federal_register file with a wildcard LIKE. The rollup carries every column
   * FR_SELECT_COLS derives from (verified equal to the old LIKE on 200 dockets).
   */
  const getFRPublicationsForDocket = useCallback(
    async (docketId: string, limit = 5): Promise<FederalRegisterDoc[]> => {
      if (!isReady) throw new Error("DuckDB not ready");
      const cleanId = stripQuotes(docketId);
      if (!cleanId) return [];

      const query = `
        SELECT ${FR_SELECT_COLS}
        FROM ${frDocketLinksRef()}
        WHERE docket_id = '${sqlStr(cleanId)}'
        ORDER BY publication_date DESC NULLS LAST
        LIMIT ${limit}
      `;
      const rows = await runCachedQuery<Record<string, unknown>>(query, ROLLUP_CACHE);
      return rows.map(normalizeFRRow);
    },
    [runCachedQuery, isReady]
  );

  /**
   * Federal Register: free-text search via DuckDB ILIKE. Used by the FR
   * section on /search. Plain substring match — there's no client-side
   * MiniSearch index for FR (parquet is too large).
   */
  const searchFederalRegister = useCallback(
    async (
      query: string,
      limit = 20,
      offset = 0,
      agencySlug?: string
    ): Promise<FederalRegisterDoc[]> => {
      if (!isReady) throw new Error("DuckDB not ready");
      const q = query.trim();
      if (!q) return [];

      const conditions = [
        `(title ILIKE '%${sqlStr(q)}%' OR abstract ILIKE '%${sqlStr(q)}%')`,
      ];
      if (agencySlug) {
        conditions.push(`agency_slugs LIKE '%${sqlStr(agencySlug)}%'`);
      }

      const sql = `
        SELECT ${FR_SELECT_COLS}
        FROM ${federalRegisterRef()}
        WHERE ${conditions.join(' AND ')}
        ORDER BY publication_date DESC NULLS LAST
        LIMIT ${limit} OFFSET ${offset}
      `;
      // Persisted: each search full-scans the ~140MB FR parquet, so results
      // survive reloads via IndexedDB. The corpus refreshes roughly daily;
      // the 6h rollup TTL bounds staleness.
      const rows = await runCachedQuery<Record<string, unknown>>(sql, ROLLUP_CACHE);
      return rows.map(normalizeFRRow);
    },
    [runCachedQuery, isReady]
  );

  /* ───────────────────── /lab (experimental) queries ───────────────────── */

  /**
   * Per-month document counts for the agency-activity small multiples on /lab.
   * Filters on document_type so the panel can show e.g. only "Rule" rows
   * against admin-transition bands.
   */
  const getDocumentCountsByAgencyMonth = useCallback(
    async (
      documentTypes: string[],
      since: string = '2014-01-01',
      agencyCodes?: string[]
    ): Promise<{ agency_code: string; document_type: string; month: string; n: number }[]> => {
      if (!isReady) throw new Error('DuckDB not ready');

      const typesIn = documentTypes.map(t => `'${sqlStr(t)}'`).join(',');
      const conditions = [
        `document_type IN (${typesIn})`,
        `${rollupMonthDate()} >= DATE '${since}'`,
      ];
      if (agencyCodes && agencyCodes.length > 0) {
        const list = agencyCodes.map(a => `'${sqlStr(a.toUpperCase())}'`).join(',');
        conditions.push(`agency_code IN (${list})`);
      }

      // Reads the pre-computed agency_monthly_volume rollup (already grouped by
      // agency/year/month/document_type) instead of scanning documents.parquet.
      const query = `
        SELECT agency_code,
               document_type,
               strftime(${rollupMonthDate()}, '%Y-%m-%d') AS month,
               SUM(document_count) AS n
        FROM ${agencyMonthlyVolumeRef()}
        WHERE ${conditions.join(' AND ')}
        GROUP BY 1, 2, 3
        ORDER BY 1, 2, 3
      `;
      const rows = await runCachedQuery<{ agency_code: string; document_type: string; month: string; n: number }>(query, ROLLUP_CACHE);
      return rows.map(r => ({ ...r, n: Number(r.n) }));
    },
    [runCachedQuery, isReady]
  );

  /**
   * Volume curve + form-letter clusters for a single docket — drives /lab
   * Panel 2 (comment orchestration). Three rolled-up shapes returned together
   * so the panel does one round-trip.
   *
   * `tier` controls how comments are grouped into clusters (see
   * getCommentClustersMultiTier for the full ladder). Defaults to 'exact' to
   * preserve existing callers; the /lab uniqueness panel passes 'near' for the
   * higher-fidelity, fuzz-tolerant default.
   */
  const getCommentVolumeAndClusters = useCallback(
    async (
      docketId: string,
      tier: 'exact' | 'template' | 'near' = 'exact'
    ): Promise<{
      docketTitle: string;
      docketAbstract: string;
      commentStartDate: string | null;
      commentEndDate: string | null;
      totals: { total: number; unique: number; empty: number };
      volumeByDay: { day: string; n: number }[];
      clusters: { hash: string; n: number; sample: string; firstDay: string; lastDay: string; tokenset: string }[];
    }> => {
      if (!isReady) throw new Error('DuckDB not ready');

      const cleanId = docketId.replace(/^"|"$/g, '').toUpperCase();
      const agency = cleanId.split('-')[0];

      // feed_summary carries the pre-joined comment_end_date from the
      // Proposed Rule document and is the authoritative answer for "when
      // did the comment period close." We fall back to dockets.parquet for
      // metadata if the docket isn't in feed_summary.
      //
      // The source resolution and the metadata read are independent — run
      // them together instead of as two serial R2 round-trips.
      const [commentsSource, metaRows] = await Promise.all([
        buildCommentsSource(agency, cleanId),
        runCachedQuery<{ title: string; abstract: string; comment_end_date: string | null }>(`
        WITH fs AS (
          SELECT title, abstract, comment_end_date
          FROM ${feedSummaryRef()}
          WHERE docket_id = '${sqlStr(cleanId)}'
          LIMIT 1
        ),
        dk AS (
          SELECT title, abstract, NULL AS comment_end_date
          FROM ${parquetRef('dockets' as RegulationsDataTypes)}
          WHERE docket_id = '${sqlStr(cleanId)}'
          LIMIT 1
        )
        SELECT * FROM fs
        UNION ALL
        SELECT * FROM dk WHERE NOT EXISTS (SELECT 1 FROM fs)
        LIMIT 1
      `, DETAIL_CACHE),
      ]);
      const docketTitle = stripQuotes(metaRows[0]?.title);
      const docketAbstract = stripQuotes(metaRows[0]?.abstract);
      const commentEndDate = metaRows[0]?.comment_end_date
        ? stripQuotes(metaRows[0].comment_end_date)
        : null;

      if (!commentsSource) {
        return {
          docketTitle,
          docketAbstract,
          commentStartDate: null,
          commentEndDate,
          totals: { total: 0, unique: 0, empty: 0 },
          volumeByDay: [],
          clusters: [],
        };
      }

      // Grouping key per tier. 'exact' keeps the original byte-identical hash;
      // 'template'/'near' reuse the portable normalization in lib/text.
      const skeleton = sqlSkeletonFinal(sqlStripContacts('display'));
      const keyExpr =
        tier === 'exact'
          ? `md5(lower(trim(comment)))`
          : tier === 'near'
            ? `md5(${sqlTokenSetKey(skeleton)})`
            : `md5(${skeleton})`;
      const keyedCTE = `
        WITH disp AS (
          SELECT comment, posted_date, ${sqlDisplayClean('comment')} AS display
          FROM ${commentsSource}
          WHERE docket_id = '${sqlStr(cleanId)}'
        ),
        keyed AS (
          SELECT comment, posted_date, display, ${keyExpr} AS k FROM disp
        )`;

      const [totals, volumeByDay, clusters, startDateRows] = await Promise.all([
        runQuery<{ total: number; unique: number; empty: number }>(`
          ${keyedCTE}
          SELECT COUNT(*) AS total,
                 COUNT(DISTINCT k) AS unique,
                 COUNT(*) FILTER (WHERE comment IS NULL OR TRIM(comment) = '') AS empty
          FROM keyed
        `),
        runQuery<{ day: string; n: number }>(`
          SELECT strftime(date_trunc('day', TRY_CAST(posted_date AS DATE)), '%Y-%m-%d') AS day,
                 COUNT(*) AS n
          FROM ${commentsSource}
          WHERE docket_id = '${sqlStr(cleanId)}'
            AND TRY_CAST(posted_date AS DATE) IS NOT NULL
          GROUP BY 1
          ORDER BY 1
        `),
        runQuery<{ hash: string; n: number; sample: string; firstDay: string; lastDay: string; tokenset: string }>(`
          ${keyedCTE}
          SELECT k AS hash,
                 COUNT(*) AS n,
                 LEFT(ANY_VALUE(display), 600) AS sample,
                 ANY_VALUE(${sqlTokenSetKey(skeleton)}) AS tokenset,
                 strftime(MIN(TRY_CAST(posted_date AS DATE)), '%Y-%m-%d') AS firstDay,
                 strftime(MAX(TRY_CAST(posted_date AS DATE)), '%Y-%m-%d') AS lastDay
          FROM keyed
          WHERE comment IS NOT NULL AND TRIM(comment) <> ''
          GROUP BY 1
          ORDER BY n DESC
          LIMIT 20
        `),
        runQuery<{ start_date: string | null }>(`
          SELECT strftime(MIN(TRY_CAST(comment_start_date AS DATE)), '%Y-%m-%d') AS start_date
          FROM ${parquetRef('documents' as RegulationsDataTypes)}
          WHERE docket_id = '${sqlStr(cleanId)}'
            AND comment_start_date IS NOT NULL
        `),
      ]);

      const commentStartDate = startDateRows[0]?.start_date
        ? stripQuotes(startDateRows[0].start_date)
        : null;

      return {
        docketTitle,
        docketAbstract,
        commentStartDate,
        commentEndDate,
        totals: {
          total: Number(totals[0]?.total ?? 0),
          unique: Number(totals[0]?.unique ?? 0),
          empty: Number(totals[0]?.empty ?? 0),
        },
        volumeByDay: volumeByDay.map(r => ({ day: r.day, n: Number(r.n) })),
        clusters: clusters.map(r => ({
          ...r,
          n: Number(r.n),
          sample: stripQuotes(r.sample),
          tokenset: stripQuotes(r.tokenset),
        })),
      };
    },
    [runQuery, runCachedQuery, isReady, buildCommentsSource]
  );

  /**
   * Pick a few random dockets that have a workable number of comments — used by
   * the /lab uniqueness panel to show how the clustering behaves on arbitrary
   * dockets, not just the curated organic/orchestrated pair. Bounds keep the
   * live clustering scans responsive. Reads only the small comments_index.
   */
  const getRandomDocketsWithComments = useCallback(
    async (
      count: number = 2,
      minComments: number = 200,
      maxComments: number = 50000
    ): Promise<{ docket_id: string; n: number }[]> => {
      if (!isReady) throw new Error('DuckDB not ready');
      const rows = await runQuery<{ docket_id: string; n: number }>(`
        SELECT docket_id, SUM(row_count) AS n
        FROM ${commentsIndexRef()}
        GROUP BY docket_id
        HAVING SUM(row_count) BETWEEN ${minComments} AND ${maxComments}
        ORDER BY random()
        LIMIT ${count}
      `);
      return rows.map(r => ({ docket_id: stripQuotes(r.docket_id), n: Number(r.n) }));
    },
    [runQuery, isReady]
  );

  /**
   * Higher-fidelity comment clustering for the /lab fidelity demo. Same shape as
   * getCommentVolumeAndClusters' totals+clusters, but the grouping key varies by
   * `tier`, demonstrating how much orchestration exact-match hides:
   *   - 'exact'    — md5(lower(trim(comment))). What the orchestration panel does
   *                  today; byte-identical only.
   *   - 'template' — md5(skeleton): HTML, contacts, all digits, case and
   *                  punctuation stripped, so letters differing only in
   *                  formatting or filled-in numbers/ZIPs collapse into one
   *                  cluster.
   *   - 'near'     — md5(sorted distinct skeleton tokens): order/edit-tolerant.
   *                  A cheap O(n) stand-in for SimHash/MinHash LSH (recommended
   *                  for the offline pipeline). Strictly coarser than 'template'.
   *
   * The transforms reuse the SQL builders in lib/text/normalize.ts — the exact
   * same logic the TS demo and (recommended) the mirror precompute would run.
   * `sample` is the cleaned display text so the panel can score stance on it.
   *
   * NOTE: this now reads the per-agency mirror, which DOES carry submitter
   * name/org columns, so the "mask the signer's own name" step (sqlStripName)
   * could be wired in here — it's just not selected yet. Currently the key is
   * body-only, so form letters collapse regardless.
   */
  const getCommentClustersMultiTier = useCallback(
    async (
      docketId: string,
      tier: 'exact' | 'template' | 'near' = 'template'
    ): Promise<{
      totals: { total: number; unique: number; empty: number };
      clusters: { hash: string; n: number; sample: string; firstDay: string; lastDay: string }[];
    }> => {
      if (!isReady) throw new Error('DuckDB not ready');

      const cleanId = docketId.replace(/^"|"$/g, '').toUpperCase();
      const agency = cleanId.split('-')[0];
      const commentsSource = await buildCommentsSource(agency, cleanId);
      if (!commentsSource) return { totals: { total: 0, unique: 0, empty: 0 }, clusters: [] };

      // CTE pipeline: clean → strip contacts → strip the submitter's own
      // name/org (one stage each, so the intermediate column is reused, not
      // recomputed) → final skeleton. The selected tier picks the grouping key.
      const keyExpr =
        tier === 'exact'
          ? `md5(lower(trim(comment)))`
          : tier === 'near'
            ? `md5(${sqlTokenSetKey('skeleton')})`
            : `md5(skeleton)`;

      const base = `
        WITH src AS (
          SELECT comment, posted_date
          FROM ${commentsSource}
          WHERE docket_id = '${sqlStr(cleanId)}'
        ),
        disp AS (
          SELECT comment, posted_date,
                 ${sqlDisplayClean('comment')} AS display
          FROM src
        ),
        keyed AS (
          SELECT comment, posted_date, display,
                 ${sqlSkeletonFinal(sqlStripContacts('display'))} AS skeleton
          FROM disp
        ),
        final AS (
          SELECT comment, posted_date, display, ${keyExpr} AS k
          FROM keyed
        )`;

      const [totals, clusters] = await Promise.all([
        runQuery<{ total: number; unique: number; empty: number }>(`
          ${base}
          SELECT COUNT(*) AS total,
                 COUNT(DISTINCT k) AS unique,
                 COUNT(*) FILTER (WHERE comment IS NULL OR TRIM(comment) = '') AS empty
          FROM final
        `),
        runQuery<{ hash: string; n: number; sample: string; firstDay: string; lastDay: string }>(`
          ${base}
          SELECT k AS hash,
                 COUNT(*) AS n,
                 LEFT(ANY_VALUE(display), 1200) AS sample,
                 strftime(MIN(TRY_CAST(posted_date AS DATE)), '%Y-%m-%d') AS firstDay,
                 strftime(MAX(TRY_CAST(posted_date AS DATE)), '%Y-%m-%d') AS lastDay
          FROM final
          WHERE comment IS NOT NULL AND TRIM(comment) <> ''
          GROUP BY 1
          ORDER BY n DESC
          LIMIT 20
        `),
      ]);

      return {
        totals: {
          total: Number(totals[0]?.total ?? 0),
          unique: Number(totals[0]?.unique ?? 0),
          empty: Number(totals[0]?.empty ?? 0),
        },
        clusters: clusters.map(r => ({ ...r, n: Number(r.n), sample: stripQuotes(r.sample) })),
      };
    },
    [runQuery, isReady, buildCommentsSource]
  );

  /**
   * Rulemaking lifecycles: per-docket Proposed→Rule pairing for /lab Panel 3.
   * Returns:
   *   - summary: per-agency percentile stats of completed rulemaking durations
   *   - completedSample: a bounded per-agency sample (fastest N + slowest N + N random middle) for the strip plot
   *   - stuck: the oldest Proposed Rules with no matching Rule across the requested agencies
   */
  const getRulemakingLifecycles = useCallback(
    async (
      agencyCodes: string[],
      samplePerAgency: number = 80,
      limitStuck: number = 20
    ): Promise<{
      summary: { agency_code: string; n: number; p10: number; p25: number; p50: number; p75: number; p90: number; min: number; max: number }[];
      completedSample: { docket_id: string; agency_code: string; title: string; proposed_date: string; final_date: string; days: number }[];
      stuck: { docket_id: string; agency_code: string; title: string; proposed_date: string; days_open: number }[];
    }> => {
      if (!isReady) throw new Error('DuckDB not ready');
      if (agencyCodes.length === 0) return { summary: [], completedSample: [], stuck: [] };

      const list = agencyCodes.map(a => `'${sqlStr(a.toUpperCase())}'`).join(',');

      // Completed Proposed→Rule pairs come pre-computed from the rollup (kind
      // ='pair'), so this no longer self-joins documents.parquet twice.
      const pairsCTE = `
        WITH pairs AS (
          SELECT docket_id, agency_code, title, proposed_date, final_date, days
          FROM ${rulemakingLifecyclesRef()}
          WHERE kind = 'pair' AND agency_code IN (${list})
        )
      `;

      const summary = await runCachedQuery<{
        agency_code: string; n: number;
        p10: number; p25: number; p50: number; p75: number; p90: number;
        min: number; max: number;
      }>(`
        ${pairsCTE}
        SELECT agency_code,
               COUNT(*) AS n,
               quantile_cont(days, 0.10) AS p10,
               quantile_cont(days, 0.25) AS p25,
               quantile_cont(days, 0.50) AS p50,
               quantile_cont(days, 0.75) AS p75,
               quantile_cont(days, 0.90) AS p90,
               MIN(days) AS min,
               MAX(days) AS max
        FROM pairs
        GROUP BY agency_code
        ORDER BY n DESC
      `, ROLLUP_CACHE);

      const completedSample = await runCachedQuery<{
        docket_id: string; agency_code: string; title: string;
        proposed_date: string; final_date: string; days: number;
      }>(`
        ${pairsCTE},
        ranked AS (
          SELECT *,
                 ROW_NUMBER() OVER (PARTITION BY agency_code ORDER BY days) AS r_low,
                 ROW_NUMBER() OVER (PARTITION BY agency_code ORDER BY days DESC) AS r_high,
                 (hash(docket_id) % 100) AS bucket
          FROM pairs
        )
        SELECT docket_id, agency_code, title,
               strftime(proposed_date, '%Y-%m-%d') AS proposed_date,
               strftime(final_date,    '%Y-%m-%d') AS final_date,
               days
        FROM ranked
        WHERE r_low <= ${samplePerAgency / 3}
           OR r_high <= ${samplePerAgency / 3}
           OR bucket < ${samplePerAgency / 3}
      `, ROLLUP_CACHE);

      // "Stuck" window: proposed at least 18 months ago (long enough that a
      // normal NPRM should have finalized) but not older than 8 years
      // (pre-2018 the parquet has thin / inconsistent Final Rule coverage
      // and pre-RIN-tracking cross-docket linkage; older "no matching Rule"
      // results are dominated by data artifacts rather than genuine
      // abandonments). Within that window we stratify by age tier so the
      // displayed sample spreads across years instead of clustering on the
      // exact boundary date.
      const stuckPerTier = Math.max(2, Math.floor(limitStuck / 3));
      // Stuck candidates (proposed, never finalized) come pre-computed from the
      // rollup (kind='stuck'); the CURRENT_DATE-relative age window, tier, and
      // days_open are derived live here so they stay accurate between rebuilds.
      const stuck = await runCachedQuery<{
        docket_id: string; agency_code: string; title: string; proposed_date: string; days_open: number;
      }>(`
        WITH candidates AS (
          SELECT docket_id, agency_code, title, proposed_date,
                 date_diff('day', proposed_date, CURRENT_DATE) AS days_open,
                 CASE
                   WHEN proposed_date >= CURRENT_DATE - INTERVAL '3 years' THEN 'recent'
                   WHEN proposed_date >= CURRENT_DATE - INTERVAL '5 years' THEN 'mid'
                   ELSE 'old'
                 END AS tier
          FROM ${rulemakingLifecyclesRef()}
          WHERE kind = 'stuck' AND agency_code IN (${list})
            AND proposed_date IS NOT NULL
            AND proposed_date <= CURRENT_DATE - INTERVAL '18 months'
            AND proposed_date >= CURRENT_DATE - INTERVAL '8 years'
        ),
        ranked AS (
          SELECT *,
                 ROW_NUMBER() OVER (PARTITION BY tier ORDER BY hash(docket_id)) AS rn
          FROM candidates
        )
        SELECT docket_id, agency_code, title,
               strftime(proposed_date, '%Y-%m-%d') AS proposed_date,
               days_open
        FROM ranked
        WHERE rn <= ${stuckPerTier}
        ORDER BY days_open DESC
      `, ROLLUP_CACHE);

      return {
        summary: summary.map(r => ({
          ...r,
          n: Number(r.n), p10: Number(r.p10), p25: Number(r.p25),
          p50: Number(r.p50), p75: Number(r.p75), p90: Number(r.p90),
          min: Number(r.min), max: Number(r.max),
        })),
        completedSample: completedSample.map(r => ({
          ...r, title: stripQuotes(r.title), days: Number(r.days),
        })),
        stuck: stuck.map(r => ({
          ...r, title: stripQuotes(r.title), days_open: Number(r.days_open),
        })),
      };
    },
    [runCachedQuery, isReady]
  );

  /**
   * Government-wide rulemaking-duration benchmark — the same Proposed→Final
   * pairing as {@link getRulemakingLifecycles}, but pooled across ALL agencies
   * with no agency filter. Returns the overall distribution (and the count of
   * agencies that contributed pairs) so a single agency's median can be framed
   * against "the typical federal rule." Computed once, cheap to memoize.
   */
  const getRulemakingLifecycleBenchmark = useCallback(
    async (): Promise<{
      n: number; agencyCount: number;
      p10: number; p25: number; p50: number; p75: number; p90: number;
    }> => {
      if (!isReady) throw new Error('DuckDB not ready');

      const rows = await runCachedQuery<{
        n: number; agency_count: number;
        p10: number; p25: number; p50: number; p75: number; p90: number;
      }>(`
        WITH pairs AS (
          SELECT agency_code, days
          FROM ${rulemakingLifecyclesRef()}
          WHERE kind = 'pair' AND agency_code IS NOT NULL
        )
        SELECT COUNT(*) AS n,
               COUNT(DISTINCT agency_code) AS agency_count,
               quantile_cont(days, 0.10) AS p10,
               quantile_cont(days, 0.25) AS p25,
               quantile_cont(days, 0.50) AS p50,
               quantile_cont(days, 0.75) AS p75,
               quantile_cont(days, 0.90) AS p90
        FROM pairs
      `, ROLLUP_CACHE);

      const r = rows[0];
      return {
        n: Number(r?.n ?? 0),
        agencyCount: Number(r?.agency_count ?? 0),
        p10: Number(r?.p10 ?? 0), p25: Number(r?.p25 ?? 0),
        p50: Number(r?.p50 ?? 0), p75: Number(r?.p75 ?? 0),
        p90: Number(r?.p90 ?? 0),
      };
    },
    [runCachedQuery, isReady]
  );

  /**
   * Rulemaking lifecycles: the agencies with the most completed Proposed→Rule
   * pairs. Used by /lab's LifecyclePanel to pick which agencies to chart when
   * no single agency is in view.
   *
   * Reads the rollup (kind = 'pair'), so ranking no longer self-joins the
   * ~57 MB documents.parquet twice just to obtain a handful of agency codes.
   * Note this counts only pairs where the final rule is dated at or after the
   * proposal — the guard build_rulemaking_lifecycles applies — so ranks differ
   * slightly from the raw document self-join this replaced.
   */
  const getTopRulemakingAgencies = useCallback(
    async (limit = 8): Promise<{ agency_code: string; n: number }[]> => {
      if (!isReady) throw new Error('DuckDB not ready');

      const rows = await runCachedQuery<{ agency_code: string; n: number }>(
        buildTopRulemakingAgenciesQuery(R2_BASE_URL, limit), ROLLUP_CACHE);

      return rows.map(r => ({ agency_code: r.agency_code, n: Number(r.n ?? 0) }));
    },
    [runCachedQuery, isReady]
  );

  /**
   * Agencies posting the most documents of the given types since `since`.
   * Used by /lab's AgencyActivityPanel to pick the small-multiples pool when
   * no single agency is in view.
   *
   * Reads agency_monthly_volume (~110 KB) instead of scanning the ~55 MB
   * documents.parquet for a handful of agency codes. `since` must be a
   * first-of-month date — the rollup buckets by year/month, so that is what
   * makes the boundary exact.
   */
  const getTopAgenciesByDocumentType = useCallback(
    async (
      documentTypes: string[],
      since: string,
      limit = 20
    ): Promise<{ agency_code: string; n: number }[]> => {
      if (!isReady) throw new Error('DuckDB not ready');
      if (documentTypes.length === 0) return [];

      const rows = await runCachedQuery<{ agency_code: string; n: number }>(
        buildTopAgenciesByDocumentTypeQuery(R2_BASE_URL, documentTypes, since, limit),
        ROLLUP_CACHE);

      return rows.map(r => ({ agency_code: r.agency_code, n: Number(r.n ?? 0) }));
    },
    [runCachedQuery, isReady]
  );

  /* ──────────── Discovery rail + agency / docket / document queries ──────────── */

  /**
   * DiscoveryRail signals — one focused query per signal kind, each capped to
   * the top few. See src/components/feed/discovery/signals.ts for the registry
   * that renders these.
   *
   *   surge    — biggest recent-month comment jump (comments_index delta). The
   *              data mirror is a snapshot, so the finest real "recent" grain is
   *              the monthly partition count, not a literal 7-day window.
   *   closing  — comment window closing within 3 days (feed_summary).
   *   spike    — agency document output in the last 30d ≥ 2× its prior-year
   *              monthly mean (documents).
   *   discussed— highest all-time comment_count (feed_summary).
   */
  const getDiscoverySignals = useCallback(
    async (perKind = 3): Promise<{
      surge: { docketId: string; agencyCode: string; title: string; recentCount: number; prevCount: number; delta: number }[];
      closing: { docketId: string; agencyCode: string; title: string; commentEndDate: string; commentCount: number }[];
      spike: { agencyCode: string; recent30d: number; baselineMonthlyMean: number; ratio: number }[];
      discussed: { docketId: string; agencyCode: string; title: string; commentCount: number }[];
    }> => {
      if (!isReady) throw new Error('DuckDB not ready');

      const [surgeRows, closingRows, spikeRows, discussedRows] = await Promise.all([
        runCachedQuery<{ docket_id: string; agency_code: string; title: string; recent_n: number; prev_n: number; delta: number }>(`
          WITH mx AS (SELECT MAX(year*12+(month-1)) AS m FROM ${commentsIndexRef()}),
          agg AS (
            SELECT docket_id, agency_code,
              CAST(SUM(row_count) FILTER (WHERE year*12+(month-1) = (SELECT m FROM mx)) AS BIGINT) AS recent_n,
              CAST(SUM(row_count) FILTER (WHERE year*12+(month-1) = (SELECT m FROM mx)-1) AS BIGINT) AS prev_n
            FROM ${commentsIndexRef()}
            WHERE year*12+(month-1) >= (SELECT m FROM mx)-1
            GROUP BY 1, 2
          )
          SELECT a.docket_id, a.agency_code, fs.title AS title,
                 a.recent_n, COALESCE(a.prev_n, 0) AS prev_n,
                 (a.recent_n - COALESCE(a.prev_n, 0)) AS delta
          FROM agg a
          LEFT JOIN ${feedSummaryRef()} fs USING (docket_id)
          WHERE a.recent_n > 0
          ORDER BY delta DESC
          LIMIT ${perKind}
        `, ROLLUP_CACHE),
        runCachedQuery<{ docket_id: string; agency_code: string; title: string; comment_end_date: string; comment_count: number }>(`
          SELECT docket_id, agency_code, title, comment_end_date, comment_count
          FROM ${feedSummaryRef()}
          WHERE TRY_CAST(comment_end_date AS TIMESTAMP)
                BETWEEN CAST(NOW() AS TIMESTAMP) AND CAST(NOW() AS TIMESTAMP) + INTERVAL '3' DAY
          ORDER BY comment_end_date ASC
          LIMIT ${perKind}
        `, ROLLUP_CACHE),
        runCachedQuery<{ agency_code: string; recent_30d: number; baseline: number; ratio: number }>(`
          SELECT agency_code, recent_30d, baseline, ratio
          FROM ${discoverySignalsRef()}
          ORDER BY ratio DESC
          LIMIT ${perKind}
        `, ROLLUP_CACHE),
        runCachedQuery<{ docket_id: string; agency_code: string; title: string; comment_count: number }>(`
          SELECT docket_id, agency_code, title, comment_count
          FROM ${feedSummaryRef()}
          ORDER BY comment_count DESC
          LIMIT ${perKind}
        `, ROLLUP_CACHE),
      ]);

      return {
        surge: surgeRows.map(r => ({
          docketId: stripQuotes(r.docket_id), agencyCode: stripQuotes(r.agency_code),
          title: stripQuotes(r.title), recentCount: Number(r.recent_n),
          prevCount: Number(r.prev_n), delta: Number(r.delta),
        })),
        closing: closingRows.map(r => ({
          docketId: stripQuotes(r.docket_id), agencyCode: stripQuotes(r.agency_code),
          title: stripQuotes(r.title), commentEndDate: stripQuotes(r.comment_end_date),
          commentCount: Number(r.comment_count),
        })),
        spike: spikeRows.map(r => ({
          agencyCode: stripQuotes(r.agency_code), recent30d: Number(r.recent_30d),
          baselineMonthlyMean: Number(r.baseline), ratio: Number(r.ratio),
        })),
        discussed: discussedRows.map(r => ({
          docketId: stripQuotes(r.docket_id), agencyCode: stripQuotes(r.agency_code),
          title: stripQuotes(r.title), commentCount: Number(r.comment_count),
        })),
      };
    },
    [runCachedQuery, isReady]
  );

  /** Daily comment volume for one docket — drives the Comments-tab area chart. */
  const getCommentVolumeByDay = useCallback(
    async (docketId: string): Promise<{ day: string; n: number }[]> => {
      if (!isReady) throw new Error('DuckDB not ready');
      const cleanId = stripQuotes(docketId).toUpperCase();
      const agency = cleanId.split('-')[0];
      const source = await buildCommentsSource(agency, cleanId);
      if (!source) return [];

      const rows = await runQuery<{ day: string; n: number }>(`
        SELECT strftime(date_trunc('day', TRY_CAST(posted_date AS DATE)), '%Y-%m-%d') AS day,
               COUNT(*) AS n
        FROM ${source}
        WHERE docket_id = '${sqlStr(cleanId)}'
          AND TRY_CAST(posted_date AS DATE) IS NOT NULL
        GROUP BY 1
        ORDER BY 1
      `);
      return rows.map(r => ({ day: r.day, n: Number(r.n) }));
    },
    [runQuery, isReady, buildCommentsSource]
  );

  /**
   * A single document by ID, for the Document page. Attachments aren't a
   * separate table in the mirror — documents.parquet carries one `file_url`
   * per row (often null), so the Document page derives a 0-or-1 attachment
   * list from it.
   */
  const getDocumentById = useCallback(
    async (docId: string): Promise<Record<string, any> | null> => {
      if (!isReady) throw new Error('DuckDB not ready');
      const cleanId = stripQuotes(docId);
      if (!cleanId) return null;
      const rows = await runQuery<Record<string, any>>(`
        SELECT document_id, docket_id, agency_code, title, document_type,
               posted_date, modify_date, comment_start_date, comment_end_date, file_url
        FROM ${parquetRef('documents' as RegulationsDataTypes)}
        WHERE document_id = '${sqlStr(cleanId)}'
        LIMIT 1
      `);
      return rows[0] ?? null;
    },
    [runQuery, isReady]
  );

  /** Open rulemakings for an agency: comment window still open, soonest first. */
  const getOpenRulemakings = useCallback(
    async (agencyCode: string, limit = 20): Promise<any[]> => {
      if (!isReady) throw new Error('DuckDB not ready');
      const upper = agencyCode.toUpperCase();
      return runCachedQuery<any>(`
        SELECT docket_id, agency_code, title, abstract, comment_count, comment_end_date, docket_type
        FROM ${feedSummaryRef()}
        WHERE agency_code = '${sqlStr(upper)}'
          AND ${sqlCommentWindowOpen(true)}
        ORDER BY comment_end_date ASC
        LIMIT ${limit}
      `, ROLLUP_CACHE);
    },
    [runCachedQuery, isReady]
  );

  /** An agency's most-commented dockets (all-time), highest first. */
  const getTopDocketsByComments = useCallback(
    async (agencyCode: string, limit = 10): Promise<any[]> => {
      if (!isReady) throw new Error('DuckDB not ready');
      const upper = agencyCode.toUpperCase();
      return runCachedQuery<any>(`
        SELECT docket_id, agency_code, title, abstract, comment_count, comment_end_date, docket_type
        FROM ${feedSummaryRef()}
        WHERE agency_code = '${sqlStr(upper)}'
        ORDER BY comment_count DESC
        LIMIT ${limit}
      `, ROLLUP_CACHE);
    },
    [runCachedQuery, isReady]
  );

  /**
   * Monthly document volume for multiple agencies in one query — backs the
   * Agencies directory sparklines (one call, no per-row fan-out). Returns a
   * Map keyed by agency code; each value is the sparse ascending month series.
   */
  const getAgencyMonthlyVolumeBatch = useCallback(
    async (codes: string[], months = 12): Promise<Map<string, { month: string; n: number }[]>> => {
      if (!isReady) throw new Error('DuckDB not ready');
      const result = new Map<string, { month: string; n: number }[]>();
      if (codes.length === 0) return result;

      const list = codes.map(c => `'${sqlStr(c.toUpperCase())}'`).join(',');
      // Reads the pre-computed agency_monthly_volume rollup and sums across
      // document types, instead of scanning the ~57 MB documents.parquet.
      const rows = await runCachedQuery<{ agency_code: string; month: string; n: number }>(`
        SELECT agency_code,
               strftime(${rollupMonthDate()}, '%Y-%m') AS month,
               SUM(document_count) AS n
        FROM ${agencyMonthlyVolumeRef()}
        WHERE agency_code IN (${list})
          AND ${rollupMonthDate()} >= date_trunc('month', CURRENT_DATE) - INTERVAL '${months - 1}' MONTH
        GROUP BY 1, 2
        ORDER BY 1, 2
      `, ROLLUP_CACHE);

      for (const code of codes) result.set(code.toUpperCase(), []);
      for (const r of rows) {
        const series = result.get(stripQuotes(r.agency_code).toUpperCase());
        if (series) series.push({ month: r.month, n: Number(r.n) });
      }
      return result;
    },
    [runCachedQuery, isReady]
  );

  /** Single-agency monthly document volume — thin wrapper over the batch. */
  const getAgencyMonthlyVolume = useCallback(
    async (agencyCode: string, months = 12): Promise<{ month: string; n: number }[]> => {
      const map = await getAgencyMonthlyVolumeBatch([agencyCode], months);
      return map.get(agencyCode.toUpperCase()) ?? [];
    },
    [getAgencyMonthlyVolumeBatch]
  );

  return {
    getData,
    getDataCount,
    getAgencies,
    getDockets,
    getDocketById,
    getRecentDocketsWithCounts,
    getFeedCount,
    getCommentsForDocket,
    getAllCommentsForDocket,
    getDocumentsForDocket,
    getCommentCounts,
    getAgencyStats,
    getPopularAgencies,
    getAllAgencyCounts,
    getRecentFederalRegister,
    getFRPublicationsForDocket,
    searchFederalRegister,
    getDocumentCountsByAgencyMonth,
    getCommentVolumeAndClusters,
    getCommentClustersMultiTier,
    getRandomDocketsWithComments,
    getRulemakingLifecycles,
    getRulemakingLifecycleBenchmark,
    getTopRulemakingAgencies,
    getTopAgenciesByDocumentType,
    getDiscoverySignals,
    getCommentVolumeByDay,
    getDocumentById,
    getOpenRulemakings,
    getTopDocketsByComments,
    getAgencyMonthlyVolume,
    getAgencyMonthlyVolumeBatch,
    isReady,
  };
}
