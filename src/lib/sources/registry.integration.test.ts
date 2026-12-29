/**
 * Runs every registry entry's real SQL against the live parquet: each sort,
 * each filter option, a search, and the index-page stats. Catches renamed
 * columns, dead filter values, and unparseable expressions.
 */
import { DuckDBInstance } from '@duckdb/node-api';
import { beforeAll, describe, expect, it } from 'vitest';

import { DATA_BASE_URL } from '../dataHost';
import { OWN_DOCKET_AGENCIES } from '../ownDocketAgencies';
import { buildOwnDocketCountsQuery, buildSourceQuery, buildStatsQuery } from './query';
import { getSource, SOURCES } from './registry';

let instance: DuckDBInstance;

beforeAll(async () => {
  instance = await DuckDBInstance.create(':memory:');
  const conn = await instance.connect();
  await conn.run('INSTALL httpfs; LOAD httpfs;');
}, 30000);

describe.concurrent('live source queries', () => {
  it.each(SOURCES.map((s) => [s.key, s] as const))('%s', async (_key, def) => {
    const conn = await instance.connect();
    const query = async (sql: string) =>
      (await conn.runAndReadAll(sql)).getRowObjects() as Record<string, unknown>[];
    const page = { limit: 3, offset: 0 };

    for (const sort of def.sortOptions) {
      const rows = await query(buildSourceQuery(def, DATA_BASE_URL, { ...page, sortKey: sort.key }));
      expect(rows.length, `sort ${sort.key}`).toBe(3);
      const row = Object.fromEntries(
        Object.entries(rows[0]).map(([k, v]) => [k, v == null ? null : String(v)]),
      );
      const card = def.toCard(row);
      expect(card.id, `sort ${sort.key}`).not.toBe('');
      expect(card.title, `sort ${sort.key}`).toBeTruthy();
    }

    for (const filter of def.filters) {
      for (const option of filter.options.filter((o) => o.value !== '')) {
        const rows = await query(
          buildSourceQuery(def, DATA_BASE_URL, {
            ...page,
            limit: 1,
            filterValues: { [filter.param]: option.value },
          }),
        );
        expect(rows.length, `${filter.param}=${option.value}`).toBe(1);
      }
    }

    await query(buildSourceQuery(def, DATA_BASE_URL, { ...page, search: 'energy' }));
    const [stats] = await query(buildStatsQuery([def], DATA_BASE_URL));
    expect(Number(stats.n)).toBeGreaterThan(0);
    if (def.recencyExpr) expect(stats.latest).toBeTruthy();
  }, 90000);
});

describe.concurrent('own-docket agency counts', () => {
  it.each(Object.entries(OWN_DOCKET_AGENCIES))('%s', async (_code, own) => {
    const conn = await instance.connect();
    const sql = buildOwnDocketCountsQuery(
      getSource(own.rulemakings)!.table,
      getSource(own.comments)!.table,
      own.commentsWhere,
      DATA_BASE_URL,
    );
    const [row] = (await conn.runAndReadAll(sql)).getRowObjects();
    expect(Number(row.dockets)).toBeGreaterThan(0);
    expect(Number(row.comments)).toBeGreaterThan(0);
  }, 60000);
});
