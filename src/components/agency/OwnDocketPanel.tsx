'use client';

import Link from 'next/link';

import { CoveragePill } from '@/components/sources/CoveragePill';
import { MiniSourceCard } from '@/components/sources/MiniSourceCard';
import { Card } from '@/components/ui/Card';
import { PanelHeader } from '@/components/ui/PanelHeader';
import { QueryErrorCard } from '@/components/ui/QueryErrorCard';
import { useSourceQueries } from '@/lib/duckdb/useSourceQueries';
import { useAsyncData } from '@/lib/hooks/useAsyncData';
import { getSource } from '@/lib/sources/registry';

interface OwnDocketPanelProps {
  /** Registry key of the source to preview, e.g. "sec-rulemakings". */
  sourceKey: string;
  /** Eyebrow label. */
  label: string;
  title: string;
  /** Source filter applied to both the preview and the "View all" link. */
  filter?: { param: string; value: string };
  limit?: number;
}

/**
 * Newest rows of one of an agency's own source tables, for agencies whose
 * dockets live outside regulations.gov. Sits where OpenRulemakings/TopDockets
 * do on other profiles.
 */
export function OwnDocketPanel({ sourceKey, label, title, filter, limit = 5 }: OwnDocketPanelProps) {
  const def = getSource(sourceKey)!;
  const { getSourceRows } = useSourceQueries();
  const { data: cards, error, refetch } = useAsyncData(
    async () => {
      const rows = await getSourceRows(def, {
        filterValues: filter ? { [filter.param]: filter.value } : {},
        limit,
        offset: 0,
      });
      return rows.map(def.toCard);
    },
    [sourceKey, filter?.param, filter?.value, limit],
  );

  const href = filter
    ? `/sources/${sourceKey}?${new URLSearchParams({ [filter.param]: filter.value })}`
    : `/sources/${sourceKey}`;

  return (
    <Card variant="gradient" interactive={false} className="p-6 min-w-0">
      <PanelHeader
        label={label}
        title={title}
        caption={
          <span className="flex items-center gap-2">
            From {def.provider}
            {def.caveat && <CoveragePill reason={def.caveat} />}
          </span>
        }
      />
      {error ? (
        <QueryErrorCard message={`Couldn't load ${def.label}.`} error={error} onRetry={refetch} />
      ) : cards === undefined ? (
        <div className="py-4 text-xs text-[var(--muted)]">Loading…</div>
      ) : cards.length === 0 ? (
        <div className="py-4 text-xs text-[var(--muted)]">No records found.</div>
      ) : (
        <div className="flex flex-col gap-2">
          {cards.map((card) => (
            <MiniSourceCard key={card.id} card={card} />
          ))}
        </div>
      )}
      <Link
        href={href}
        className="inline-block mt-4 text-xs text-[var(--accent-primary)] hover:underline"
      >
        View all →
      </Link>
    </Card>
  );
}
