'use client';

import { useCallback } from 'react';

import { useDuckDB, R2_BASE_URL } from './context';
import { ROLLUP_CACHE, DETAIL_CACHE, LIST_CACHE } from './cachePresets';
import {
  buildAgendaForDocketQuery,
  buildCountQuery,
  buildLitigationForAgencyQuery,
  buildOwnDocketCountsQuery,
  buildSourceQuery,
  buildStatsQuery,
  ownDocketPredicates,
  type SourceQueryOpts,
} from '@/lib/sources/query';
import { SOURCES, FEDERAL_REGISTER_ENTRY, getSource } from '@/lib/sources/registry';
import type { SourceCardModel, SourceDef, SourceRow, SourceStats } from '@/lib/sources/types';
import { getOwnDocketAgency, nativeDocketId } from '@/lib/ownDocketAgencies';
import { stripQuotes } from '@/lib/utils/fieldFormat';

/**
 * Normalize a raw DuckDB row for the all-VARCHAR source tables: every value
 * becomes a clean string or null. Empty strings collapse to null — live
 * sampling showed nulls dominate and the handful of '' values (3 bill titles,
 * 1 case name) mean "missing" too, and null-collapse keeps semantics like
 * "date_terminated === null ⇒ case still pending" honest.
 */
function normalizeSourceRow(raw: Record<string, unknown>): SourceRow {
  const row: SourceRow = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value == null) {
      row[key] = null;
    } else {
      const s = stripQuotes(String(value)).trim();
      row[key] = s === '' ? null : s;
    }
  }
  return row;
}

/**
 * Generic data access for the /sources section. All per-source knowledge
 * (projection, sorts, filters) comes in via the registry's `SourceDef`; this
 * hook only owns execution, caching, and row normalization.
 */
export function useSourceQueries() {
  const { runCachedQuery, isReady } = useDuckDB();

  /** One page of rows for a source browser. */
  const getSourceRows = useCallback(
    async (def: SourceDef, opts: SourceQueryOpts): Promise<SourceRow[]> => {
      if (!isReady) throw new Error('DuckDB not ready');
      const sql = buildSourceQuery(def, R2_BASE_URL, opts);
      // Every page of a browse shares LIST_CACHE (in-memory, short TTL).
      // Persisting only page 1 (the feed/FR gate) would let a stale
      // IndexedDB first page pair with a fresh page-2 scan after the daily
      // republish — duplicating/dropping rows at the page boundary.
      const rows = await runCachedQuery<Record<string, unknown>>(sql, LIST_CACHE);
      return rows.map(normalizeSourceRow);
    },
    [runCachedQuery, isReady],
  );

  /**
   * Row count + freshness per source table for the index page, including the
   * Federal Register's index-only entry. Reports each table as it resolves, so
   * one slow parquet doesn't hold back the other tiles.
   */
  const getSourceStats = useCallback(async (
    onStats: (table: string, stats: SourceStats) => void,
  ): Promise<void> => {
    if (!isReady) throw new Error('DuckDB not ready');
    const entries = [
      { table: FEDERAL_REGISTER_ENTRY.table, recencyExpr: FEDERAL_REGISTER_ENTRY.recencyExpr },
      ...SOURCES.map((s) => ({ table: s.table, recencyExpr: s.recencyExpr })),
    ];
    // One query per table rather than a single UNION ALL: a missing or
    // mid-republish parquet then costs only its own tile's stats instead of
    // zeroing every tile (the MCP server's skip-missing-table idiom).
    await Promise.allSettled(
      entries.map(async (e) => {
        const [row] = await runCachedQuery<{ tbl: string; n: unknown; latest: unknown }>(
          buildStatsQuery([e], R2_BASE_URL),
          ROLLUP_CACHE,
        );
        if (!row) return;
        const latest = row.latest == null ? null : stripQuotes(String(row.latest));
        onStats(e.table, { count: Number(row.n ?? 0), latest: latest || null });
      }),
    );
  }, [runCachedQuery, isReady]);

  /**
   * Unified Agenda entries for one docket, mapped to card models via the
   * registry (docket → FR documents → RINs → agenda, latest edition per RIN).
   * Returns [] when the chain has no links — callers fail soft.
   */
  const getAgendaForDocket = useCallback(
    async (docketId: string, limit = 5) => {
      if (!isReady) throw new Error('DuckDB not ready');
      const def = getSource('unified-agenda')!;
      const sql = buildAgendaForDocketQuery(def, docketId, R2_BASE_URL, limit);
      const rows = await runCachedQuery<Record<string, unknown>>(sql, DETAIL_CACHE);
      return rows.map(normalizeSourceRow).map(def.toCard);
    },
    [runCachedQuery, isReady],
  );

  /**
   * Recent APA-review suits whose case name mentions the agency's full name,
   * mapped to card models via the registry. Callers must pass a real full
   * name (never a bare agency code — see buildLitigationForAgencyQuery).
   */
  const getLitigationForAgency = useCallback(
    async (agencyName: string, limit = 4) => {
      if (!isReady) throw new Error('DuckDB not ready');
      const def = getSource('court-dockets')!;
      const sql = buildLitigationForAgencyQuery(def, agencyName, R2_BASE_URL, limit);
      const rows = await runCachedQuery<Record<string, unknown>>(sql, DETAIL_CACHE);
      return rows.map(normalizeSourceRow).map(def.toCard);
    },
    [runCachedQuery, isReady],
  );

  /**
   * Docket + public-comment counts for one agency that runs its own dockets.
   * Those agencies are all zeros in the regulations.gov `agency_stats` rollup.
   */
  const getOwnDocketCounts = useCallback(
    async (code: string): Promise<{ dockets: number; comments: number }> => {
      if (!isReady) throw new Error('DuckDB not ready');
      const own = getOwnDocketAgency(code);
      if (!own) throw new Error(`${code} does not run its own dockets`);
      const [row] = await runCachedQuery<{ dockets: unknown; comments: unknown }>(
        buildOwnDocketCountsQuery(
          getSource(own.rulemakings)!.table,
          getSource(own.comments)!.table,
          own.commentsWhere,
          R2_BASE_URL,
        ),
        ROLLUP_CACHE,
      );
      return { dockets: Number(row.dockets), comments: Number(row.comments) };
    },
    [runCachedQuery, isReady],
  );

  /** One docket of an own-docket agency as a card model, or null if there's no such docket. */
  const getOwnDocket = useCallback(
    async (code: string, docketId: string): Promise<SourceCardModel | null> => {
      if (!isReady) throw new Error('DuckDB not ready');
      const own = getOwnDocketAgency(code);
      const nativeId = nativeDocketId(code, docketId);
      if (!own || !nativeId) return null;
      const def = getSource(own.rulemakings)!;
      const where = ownDocketPredicates(own, nativeId).docket;
      const [row] = await runCachedQuery<Record<string, unknown>>(
        buildSourceQuery(def, R2_BASE_URL, { where, limit: 1, offset: 0 }),
        DETAIL_CACHE,
      );
      return row ? def.toCard(normalizeSourceRow(row)) : null;
    },
    [runCachedQuery, isReady],
  );

  /** How many public comments an own-docket agency's docket has. */
  const getOwnDocketCommentCount = useCallback(
    async (code: string, docketId: string): Promise<number> => {
      if (!isReady) throw new Error('DuckDB not ready');
      const own = getOwnDocketAgency(code);
      const nativeId = nativeDocketId(code, docketId);
      if (!own || !nativeId) return 0;
      const [row] = await runCachedQuery<{ n: unknown }>(
        buildCountQuery(
          getSource(own.comments)!.table,
          ownDocketPredicates(own, nativeId).comments,
          R2_BASE_URL,
        ),
        DETAIL_CACHE,
      );
      return Number(row?.n ?? 0);
    },
    [runCachedQuery, isReady],
  );

  /** The first `limit` public comments on one own-docket agency's docket. */
  const getOwnDocketComments = useCallback(
    async (code: string, docketId: string, limit: number): Promise<SourceCardModel[]> => {
      if (!isReady) throw new Error('DuckDB not ready');
      const own = getOwnDocketAgency(code);
      const nativeId = nativeDocketId(code, docketId);
      if (!own || !nativeId) return [];
      const def = getSource(own.comments)!;
      const where = ownDocketPredicates(own, nativeId).comments;
      const rows = await runCachedQuery<Record<string, unknown>>(
        buildSourceQuery(def, R2_BASE_URL, { where, limit, offset: 0 }),
        LIST_CACHE,
      );
      return rows.map(normalizeSourceRow).map(def.toCard);
    },
    [runCachedQuery, isReady],
  );

  return {
    getOwnDocket, getOwnDocketCommentCount, getOwnDocketComments,
    getSourceRows, getSourceStats, getOwnDocketCounts, getAgendaForDocket, getLitigationForAgency, isReady };
}
