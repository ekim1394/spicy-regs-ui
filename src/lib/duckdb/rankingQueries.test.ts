import { describe, it, expect } from 'vitest';

import {
  buildTopAgenciesByDocumentTypeQuery,
  buildTopRulemakingAgenciesQuery,
} from './rankingQueries';

const BASE = 'https://r2.example.dev';

/**
 * The point of these tests: both ranking passes previously scanned
 * documents.parquet long after the panels they feed had moved to rollups. The
 * `not.toContain('documents.parquet')` assertions are the regression guard —
 * they are the reason this file exists.
 */
describe('buildTopRulemakingAgenciesQuery', () => {
  it('reads the rulemaking_lifecycles rollup, never documents.parquet', () => {
    const sql = buildTopRulemakingAgenciesQuery(BASE, 8);
    expect(sql).toContain(`read_parquet('${BASE}/rulemaking_lifecycles.parquet')`);
    expect(sql).not.toContain('documents.parquet');
  });

  it("counts only completed pairs, excluding stuck proposals and null agencies", () => {
    const sql = buildTopRulemakingAgenciesQuery(BASE, 8);
    expect(sql).toContain("kind = 'pair'");
    expect(sql).toContain('agency_code IS NOT NULL');
    expect(sql).not.toContain("'stuck'");
  });

  it('ranks highest-first and applies the limit', () => {
    const sql = buildTopRulemakingAgenciesQuery(BASE, 8);
    expect(sql).toContain('ORDER BY n DESC');
    expect(sql).toContain('LIMIT 8');
  });

  it('clamps a nonsensical limit to a positive integer', () => {
    expect(buildTopRulemakingAgenciesQuery(BASE, 0)).toContain('LIMIT 1');
    expect(buildTopRulemakingAgenciesQuery(BASE, -5)).toContain('LIMIT 1');
    expect(buildTopRulemakingAgenciesQuery(BASE, 7.9)).toContain('LIMIT 7');
  });
});

describe('buildTopAgenciesByDocumentTypeQuery', () => {
  it('reads the agency_monthly_volume rollup, never documents.parquet', () => {
    const sql = buildTopAgenciesByDocumentTypeQuery(BASE, ['Rule'], '2016-08-01', 20);
    expect(sql).toContain(`read_parquet('${BASE}/agency_monthly_volume.parquet')`);
    expect(sql).not.toContain('documents.parquet');
  });

  it('sums the pre-grouped document_count rather than counting rows', () => {
    const sql = buildTopAgenciesByDocumentTypeQuery(BASE, ['Rule'], '2016-08-01', 20);
    expect(sql).toContain('SUM(document_count) AS n');
    expect(sql).not.toContain('COUNT(*)');
  });

  it('filters the month bucket by the reconstructed first-of-month date', () => {
    const sql = buildTopAgenciesByDocumentTypeQuery(BASE, ['Rule'], '2016-08-01', 20);
    expect(sql).toContain('make_date(CAST(year AS INTEGER), CAST(month AS INTEGER), 1)');
    expect(sql).toContain("DATE '2016-08-01'");
  });

  it('handles multiple document types', () => {
    const sql = buildTopAgenciesByDocumentTypeQuery(BASE, ['Rule', 'Proposed Rule'], '2016-08-01', 5);
    expect(sql).toContain("document_type IN ('Rule','Proposed Rule')");
  });

  it('escapes quotes in document types and the since date', () => {
    const sql = buildTopAgenciesByDocumentTypeQuery(BASE, ["O'Rule"], "2016-08-01'; DROP", 5);
    expect(sql).toContain("'O''Rule'");
    expect(sql).toContain("2016-08-01''; DROP");
  });
});
