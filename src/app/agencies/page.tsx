'use client';

import { useState, useEffect, useMemo } from 'react';
import { PageShell } from '@/components/ui/PageShell';
import { SectionLabel } from '@/components/ui/SectionLabel';
import { AgenciesTable } from '@/components/agencies/AgenciesTable';
import { useDuckDBService } from '@/lib/duckdb/useDuckDBService';
import { useAsyncData } from '@/lib/hooks/useAsyncData';
import { getAllKnownAgenciesByDept } from '@/lib/agencyMetadata';

export default function AgenciesPage() {
  const { getAllAgencyCounts, getAgencyMonthlyVolumeBatch, isReady } = useDuckDBService();

  // Department-grouped agency list comes from bundled JSON — instant, no DuckDB.
  const groups = useMemo(() => getAllKnownAgenciesByDept(), []);
  const allCodes = useMemo(
    () => groups.flatMap((g) => g.agencies.map((a) => a.code)),
    [groups],
  );

  // Counts (cheap: docket + comment-index GROUP BYs) drive the table rows and
  // paint first. Sparklines render flat until volume lands.
  const { data: countsData } = useAsyncData(() => getAllAgencyCounts(), []);
  const counts = countsData ?? {};

  // Sparklines read the agency_monthly_volume rollup (~110 KB, already grouped
  // by agency/year/month), so they no longer wait behind an idle callback — the
  // scan that deferral protected against was the ~55 MB documents.parquet, and
  // that path is gone. Fetch immediately so the series paint with the table.
  const [volume, setVolume] = useState<Map<string, { month: string; n: number }[]>>(new Map());

  useEffect(() => {
    if (!isReady) return;
    let cancelled = false;
    getAgencyMonthlyVolumeBatch(allCodes, 12)
      .then((v) => { if (!cancelled) setVolume(v); })
      .catch((err) => console.error('agency volume:', err));
    return () => { cancelled = true; };
  }, [isReady, allCodes, getAgencyMonthlyVolumeBatch]);

  return (
    <PageShell maxWidth="4xl">
      <SectionLabel label="Directory" />
      <h1 className="font-serif text-3xl text-[var(--foreground)] mt-1 mb-5">Agencies</h1>

      <AgenciesTable groups={groups} counts={counts} volume={volume} />
    </PageShell>
  );
}
