import { Map as MapIcon, MessageSquareText, Scale } from 'lucide-react';

import { formatDate } from './format';
import type { SourceDef } from './types';

/** EPA/DOI/OSHA program codes in `state_program_approvals` → display labels. */
const PROGRAMS: Record<string, string> = {
  sip: 'Air (SIP)',
  smcra: 'Surface mining (SMCRA)',
  rcra: 'Hazardous waste (RCRA)',
  state_plan_111d: 'Clean Air Act 111(d)',
  title_v: 'Air permits (Title V)',
  ust: 'Underground tanks',
  ocs_air: 'Offshore air',
  uic: 'Underground injection',
  osha_state_plan: 'OSHA state plan',
  mswlf: 'Municipal landfills',
};

/** Every jurisdiction present in `state_program_approvals`. */
const JURISDICTIONS =
  'AK AL AR AS AZ CA CO CT DC DE FL GA GU HI IA ID IL IN KS KY LA MA MD ME MI MN MO MP MS MT NC ND NE NH NJ NM NV NY OH OK OR PA PR RI SC SD TN TX UT VA VI VT WA WI WV WY'.split(
    ' ',
  );

const FORUM_LABELS: Record<string, string> = {
  stage: 'Rulemaking stage',
  petition: 'Petition',
  general_notice: 'General notice',
};

/** State rulemaking, plus federal action on state-run programs. */
export const STATE_SOURCES: SourceDef[] = [
  {
    key: 'state-actions',
    table: 'state_actions',
    label: 'State Regulatory Actions',
    description:
      'State rulemakings — the state counterpart of a federal docket — from the Virginia Regulatory Town Hall.',
    category: 'state',
    provider: 'Virginia Town Hall',
    caveat: 'Virginia only so far',
    icon: Scale,
    selectCols:
      'jurisdiction, action_id, title, summary, agency, board, chapter_citation, chapter_title, withdrawn_date, url',
    searchFields: ['title', 'summary', 'agency', 'board', 'chapter_citation'],
    tiebreak: 'jurisdiction ASC, action_id DESC',
    // The table has no action date; IDs are assigned in sequence.
    defaultSort: 'newest',
    sortOptions: [
      { key: 'newest', label: 'Newest', orderBy: 'action_id DESC' },
      { key: 'title', label: 'Title A–Z', orderBy: 'title ASC' },
    ],
    filters: [
      {
        param: 'status',
        label: 'Status',
        field: 'withdrawn_date',
        options: [
          { value: '', label: 'All actions' },
          { value: 'active', label: 'Not withdrawn', where: 'withdrawn_date IS NULL' },
          { value: 'withdrawn', label: 'Withdrawn', where: 'withdrawn_date IS NOT NULL' },
        ],
      },
    ],
    recencyExpr: null,
    toCard: (row) => ({
      id: `${row.jurisdiction}-${row.action_id}`,
      chips: [
        row.jurisdiction ? { label: row.jurisdiction, variant: 'accent' as const } : null,
        row.withdrawn_date ? { label: 'Withdrawn' } : null,
        row.chapter_citation ? { label: row.chapter_citation, variant: 'code' as const } : null,
      ].filter((c) => c !== null),
      title: row.title || '(untitled action)',
      href: row.url,
      body: row.summary ?? row.chapter_title,
      metaLeft: row.board ?? row.agency,
      metaRight: formatDate(row.withdrawn_date)
        ? `Withdrawn ${formatDate(row.withdrawn_date)}`
        : null,
      linkLabel: 'townhall.virginia.gov',
    }),
  },
  {
    key: 'state-comments',
    table: 'state_comments',
    label: 'State Comments',
    description:
      'Public comments on state regulatory actions, petitions, and notices from the Virginia Regulatory Town Hall.',
    category: 'state',
    provider: 'Virginia Town Hall',
    caveat: 'Virginia only so far',
    icon: MessageSquareText,
    // The full comment text (~30 MB) is left out: cards link to it instead.
    selectCols:
      'jurisdiction, comment_id, forum_type, commenter, organization, title, posted_date, url',
    searchFields: ['title', 'commenter', 'organization'],
    tiebreak: 'jurisdiction ASC, comment_id DESC',
    defaultSort: 'recent',
    sortOptions: [
      { key: 'recent', label: 'Recently posted', orderBy: 'posted_date DESC NULLS LAST' },
      { key: 'oldest', label: 'Oldest', orderBy: 'posted_date ASC NULLS LAST' },
    ],
    filters: [
      {
        param: 'forum',
        label: 'Forum',
        field: 'forum_type',
        options: [
          { value: '', label: 'All forums' },
          ...Object.entries(FORUM_LABELS).map(([value, label]) => ({ value, label })),
        ],
      },
    ],
    recencyExpr: 'CAST(MAX(TRY_CAST(posted_date AS DATE)) AS VARCHAR)',
    toCard: (row) => ({
      id: `${row.jurisdiction}-${row.comment_id}`,
      chips: [
        row.jurisdiction ? { label: row.jurisdiction, variant: 'accent' as const } : null,
        row.forum_type ? { label: FORUM_LABELS[row.forum_type] ?? row.forum_type } : null,
      ].filter((c) => c !== null),
      title: row.title || '(untitled comment)',
      href: row.url,
      metaLeft: [row.commenter, row.organization].filter(Boolean).join(', ') || null,
      metaRight: formatDate(row.posted_date) ? `Posted ${formatDate(row.posted_date)}` : null,
      linkLabel: 'townhall.virginia.gov',
    }),
  },
  {
    key: 'state-program-approvals',
    table: 'state_program_approvals',
    label: 'State Program Actions',
    description:
      'Federal Register rules and proposals on state-run programs, such as state air plans, hazardous waste, and workplace safety.',
    category: 'state',
    provider: 'federalregister.gov',
    caveat: 'State read from the document title; a listing does not mean approval',
    icon: MapIcon,
    selectCols:
      'document_number, publication_date, document_type, title, jurisdiction, program, cfr_title, cfr_part, html_url',
    searchFields: ['title', 'document_number'],
    tiebreak: 'document_number ASC, jurisdiction ASC, program ASC, cfr_title ASC, cfr_part ASC',
    defaultSort: 'recent',
    sortOptions: [
      { key: 'recent', label: 'Recently published', orderBy: 'publication_date DESC NULLS LAST' },
      { key: 'oldest', label: 'Oldest', orderBy: 'publication_date ASC NULLS LAST' },
    ],
    filters: [
      {
        param: 'state',
        label: 'State',
        field: 'jurisdiction',
        options: [
          { value: '', label: 'All states' },
          ...JURISDICTIONS.map((code) => ({ value: code, label: code })),
        ],
      },
      {
        param: 'program',
        label: 'Program',
        field: 'program',
        options: [
          { value: '', label: 'All programs' },
          ...Object.entries(PROGRAMS).map(([value, label]) => ({ value, label })),
        ],
      },
      {
        param: 'type',
        label: 'Type',
        field: 'document_type',
        options: [
          { value: '', label: 'Rules and proposals' },
          { value: 'Rule', label: 'Rule' },
          { value: 'Proposed Rule', label: 'Proposed Rule' },
        ],
      },
    ],
    recencyExpr: 'CAST(MAX(TRY_CAST(publication_date AS DATE)) AS VARCHAR)',
    toCard: (row) => ({
      id: `${row.document_number}-${row.jurisdiction}-${row.program}-${row.cfr_title}-${row.cfr_part}`,
      chips: [
        row.jurisdiction ? { label: row.jurisdiction, variant: 'accent' as const } : null,
        row.document_type ? { label: row.document_type } : null,
        row.program ? { label: PROGRAMS[row.program] ?? row.program } : null,
        row.cfr_title && row.cfr_part
          ? { label: `${row.cfr_title} CFR Part ${row.cfr_part}`, variant: 'code' as const }
          : null,
      ].filter((c) => c !== null),
      title: row.title || '(untitled document)',
      href: row.html_url,
      metaRight: formatDate(row.publication_date)
        ? `Published ${formatDate(row.publication_date)}`
        : null,
      linkLabel: 'federalregister.gov',
    }),
  },
];
