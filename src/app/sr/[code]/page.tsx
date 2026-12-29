'use client';

import { useParams } from 'next/navigation';
import Link from 'next/link';
import { PageShell } from '@/components/ui/PageShell';
import { AgencyActivityPanel } from '@/components/lab/AgencyActivityPanel';
import { LifecyclePanel } from '@/components/lab/LifecyclePanel';
import { OpenRulemakings } from '@/components/agency/OpenRulemakings';
import { TopDockets } from '@/components/agency/TopDockets';
import { AgencyMasthead } from '@/components/agency/AgencyMasthead';
import { AgencyLitigation } from '@/components/agency/AgencyLitigation';
import { RelatedAgencies } from '@/components/agency/RelatedAgencies';
import { ViewAllDocketsCard } from '@/components/agency/ViewAllDocketsCard';
import { OwnDocketPanel } from '@/components/agency/OwnDocketPanel';
import { InView } from '@/components/ui/InView';
import { getOwnDocketAgency } from '@/lib/ownDocketAgencies';

export default function AgencyProfilePage() {
  const params = useParams();
  const agencyCode = ((params.code as string) || '').toUpperCase();

  const own = getOwnDocketAgency(agencyCode);

  return (
    <PageShell maxWidth="4xl">
      {/* Breadcrumb */}
      <nav className="text-xs text-[var(--muted)] mb-4">
        <Link href="/agencies" className="hover:text-[var(--foreground)]">Agencies</Link>
        {' → '}
        <span className="text-[var(--foreground)]">sr/{agencyCode}</span>
      </nav>

      {/* Hierarchy, top → bottom:
          1. Identity   — who the agency is + its scale (masthead, all breakpoints)
          2. Doing now  — open comment windows you can act on
          3. Footprint  — the dockets that have drawn the most public attention
          4. Interpretation — the lab viz, "showing through" once you're grounded */}

      {/* 1 — Identity */}
      <AgencyMasthead agencyCode={agencyCode} />

      {/* 2 + 3 — Current activity + footprint */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 mb-8">
        {own ? (
          <>
            <OwnDocketPanel
              sourceKey={own.rulemakings}
              label={own.rulemakingsLabel}
              title={`Latest ${own.rulemakingsLabel}`}
            />
            <OwnDocketPanel
              sourceKey={own.comments}
              label="comments"
              title={own.commentsLabel}
              filter={own.commentsFilter}
            />
          </>
        ) : (
          <>
            <OpenRulemakings agencyCode={agencyCode} />
            <TopDockets agencyCode={agencyCode} />
          </>
        )}
      </div>

      {/* 3.5 — Oversight: recent APA suits naming the agency (fail-soft;
          renders nothing when the litigation corpus has no name match). */}
      <AgencyLitigation agencyCode={agencyCode} />

      {/* 4 — Interpretive data viz. Deferred until scrolled near: each panel's
          mount fires a full documents.parquet scan, so the masthead + open/top
          dockets stay interactive and the scans only run if the user reads on. */}
      {/* The lifecycle panel needs regulations.gov dockets, so it's skipped for
          agencies that run their own. Activity counts Federal Register documents,
          which every agency but the PCAOB (a nonprofit) publishes. */}
      {!own && (
        <InView minHeight={420}>
          <LifecyclePanel agencyCode={agencyCode} />
        </InView>
      )}
      {agencyCode !== 'PCAOB' && (
        <InView minHeight={420}>
          <AgencyActivityPanel agencyCode={agencyCode} />
        </InView>
      )}

      {/* 5 — Onward: sibling agencies + a full docket browse, so the page ends
          with somewhere to go rather than trailing off after the viz. */}
      <RelatedAgencies agencyCode={agencyCode} />
      {!own && <ViewAllDocketsCard agencyCode={agencyCode} />}
    </PageShell>
  );
}
