'use client';

import { useState } from 'react';
import Link from 'next/link';
import { ExternalLink, Loader2 } from 'lucide-react';

import { AgencyIdentity } from '@/components/agency/AgencyIdentity';
import { DocketHeader } from '@/components/docket/DocketHeader';
import { RelatedDockets } from '@/components/feed/RelatedDockets';
import { CoveragePill } from '@/components/sources/CoveragePill';
import { SourceCard } from '@/components/sources/SourceCard';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { PageShell } from '@/components/ui/PageShell';
import { QueryErrorCard } from '@/components/ui/QueryErrorCard';
import { SectionLabel } from '@/components/ui/SectionLabel';
import { useSourceQueries } from '@/lib/duckdb/useSourceQueries';
import { useAsyncData } from '@/lib/hooks/useAsyncData';
import { usePageTitle } from '@/lib/hooks/usePageTitle';
import { getOwnDocketAgency } from '@/lib/ownDocketAgencies';
import { getSource } from '@/lib/sources/registry';

const PAGE_SIZE = 20;

interface OwnDocketDetailProps {
  agencyCode: string;
  docketId: string;
}

/**
 * Docket page for agencies that run their own dockets (SEC, FCC, …). The
 * regulations.gov tables know nothing about these, so everything here comes from
 * the agency's own source tables and links to the agency's site.
 */
export function OwnDocketDetail({ agencyCode, docketId }: OwnDocketDetailProps) {
  const own = getOwnDocketAgency(agencyCode)!;
  const commentsDef = getSource(own.comments)!;
  const { getOwnDocket, getOwnDocketComments, getOwnDocketCommentCount } = useSourceQueries();
  const [limit, setLimit] = useState(PAGE_SIZE);

  const docketQ = useAsyncData(() => getOwnDocket(agencyCode, docketId), [agencyCode, docketId]);
  const countQ = useAsyncData(
    () => getOwnDocketCommentCount(agencyCode, docketId), [agencyCode, docketId],
  );
  const commentsQ = useAsyncData(
    () => getOwnDocketComments(agencyCode, docketId, limit), [agencyCode, docketId, limit],
    { keepPreviousData: true },
  );

  const docket = docketQ.data;
  usePageTitle(docket ? `${docket.title} (Docket ${docketId})` : null);

  if (docketQ.error) {
    return (
      <PageShell maxWidth="4xl" mainClassName="w-full max-w-4xl mx-auto px-4 py-16">
        <QueryErrorCard message="Couldn't load this docket." error={docketQ.error} onRetry={docketQ.refetch} />
      </PageShell>
    );
  }

  // `undefined` = still resolving; `null` = resolved but no such docket.
  if (docket === undefined) {
    return (
      <PageShell mainClassName="flex justify-center py-24">
        <Loader2 size={32} className="animate-spin text-[var(--accent-primary)]" />
      </PageShell>
    );
  }

  if (!docket) {
    return (
      <PageShell maxWidth="4xl" mainClassName="w-full max-w-4xl mx-auto px-4 py-16 text-center">
        <h1 className="text-2xl font-bold mb-2">Docket not found</h1>
        <p className="text-[var(--muted)] mb-4">{docketId}</p>
        <Link href={`/sr/${agencyCode}`} className="text-[var(--accent-primary)] hover:underline">
          ← Back to sr/{agencyCode}
        </Link>
      </PageShell>
    );
  }

  const comments = commentsQ.data;
  const count = countQ.data;

  return (
    <PageShell maxWidth="4xl">
      <nav className="text-xs text-[var(--muted)] mb-4">
        <Link href="/feed" className="hover:text-[var(--foreground)]">Feed</Link>
        {' → '}
        <Link href={`/sr/${agencyCode}`} className="hover:text-[var(--foreground)]">sr/{agencyCode}</Link>
        {' → '}
        <span className="text-[var(--foreground)]">Docket</span>
      </nav>

      <div className="flex gap-6">
        <div className="flex-1 min-w-0 flex flex-col gap-6">
          <DocketHeader
            agencyCode={agencyCode}
            docketId={docketId}
            title={docket.title}
            abstract={docket.body || undefined}
          />

          <section>
            <SectionLabel label="Details" className="mb-2" />
            <Card interactive={false} className="p-4 flex flex-wrap items-center gap-x-3 gap-y-2 text-sm">
              {docket.chips.map((chip, i) => (
                <Badge key={`${chip.label}-${i}`} variant={chip.variant ?? 'neutral'} size="xs">
                  {chip.label}
                </Badge>
              ))}
              {docket.metaRight && <span className="text-[var(--muted)]">{docket.metaRight}</span>}
              {docket.href && (
                <a
                  href={docket.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="ml-auto inline-flex items-center gap-1 font-medium text-[var(--accent-primary)] hover:underline"
                >
                  View on {docket.linkLabel ?? getSource(own.rulemakings)!.provider}
                  <ExternalLink size={13} />
                </a>
              )}
            </Card>
          </section>

          <section>
            <div className="flex items-center gap-2 mb-2">
              <SectionLabel label="Comments" caption={count?.toLocaleString()} />
              {commentsDef.caveat && <CoveragePill reason={commentsDef.caveat} />}
            </div>
            {commentsQ.error ? (
              <QueryErrorCard
                message="Couldn't load comments for this docket."
                error={commentsQ.error}
                onRetry={commentsQ.refetch}
              />
            ) : comments === undefined ? (
              <Card interactive={false} className="flex justify-center py-8">
                <Loader2 size={20} className="animate-spin text-[var(--accent-primary)]" />
              </Card>
            ) : comments.length === 0 ? (
              <Card interactive={false} className="p-4 text-sm text-[var(--muted)]">
                No public comments on this docket in our data.
              </Card>
            ) : (
              <div className="flex flex-col gap-2">
                {comments.map((card) => (
                  <SourceCard key={card.id} card={card} />
                ))}
                {count !== undefined && comments.length < count && (
                  <Button
                    variant="secondary"
                    className="self-center mt-2"
                    disabled={commentsQ.isFetching}
                    onClick={() => setLimit((n) => n + PAGE_SIZE)}
                  >
                    Show more
                  </Button>
                )}
              </div>
            )}
          </section>
        </div>

        <div className="hidden lg:block w-72 flex-shrink-0">
          <div className="sticky top-20 flex flex-col gap-6">
            <AgencyIdentity agencyCode={agencyCode} label="Agency" cta="View agency profile →" />
            <RelatedDockets docketId={docketId} title={docket.title} />
          </div>
        </div>
      </div>
    </PageShell>
  );
}
