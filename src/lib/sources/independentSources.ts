import {
  Antenna,
  BadgeCheck,
  Banknote,
  ChartCandlestick,
  Disc3,
  FileText,
  Mail,
  PiggyBank,
  Vote,
} from 'lucide-react';

import {
  countLabel,
  fccDocketUrl,
  formatDate,
  jsonStrings,
  sentenceCase,
  summarizeList,
} from './format';
import type { SourceChip, SourceDef, SourceFilterOption } from './types';

/** Drop the empty slots from a card's chip list. */
function chips(...items: (SourceChip | null)[]): SourceChip[] {
  return items.filter((c) => c !== null);
}

const accent = (label: string | null): SourceChip | null =>
  label ? { label, variant: 'accent' } : null;
const code = (label: string | null): SourceChip | null =>
  label ? { label, variant: 'code' } : null;
const plain = (label: string | null): SourceChip | null => (label ? { label } : null);

/** "Filed Jul 16, 2026", or null when the date is missing. */
function dated(verb: string, iso: string | null): string | null {
  const date = formatDate(iso);
  return date ? `${verb} ${date}` : null;
}

/** Select options whose label is the stored value, behind an "All" default. */
function options(allLabel: string, values: string[]): SourceFilterOption[] {
  return [{ value: '', label: allLabel }, ...values.map((value) => ({ value, label: value }))];
}

/**
 * Agencies that run their own dockets outside regulations.gov: one entry for
 * each agency's rulemakings and one for its comments or filings.
 *
 * The comment tables carry extracted letter text (`text_content`, up to ~30 MB
 * each). It is deliberately not projected or searched, since that would make
 * every page download it; cards link to the original letter instead.
 */
export const INDEPENDENT_SOURCES: SourceDef[] = [
  // ── SEC ─────────────────────────────────────────────────────────────────
  {
    key: 'sec-rulemakings',
    table: 'sec_rulemakings',
    label: 'SEC Rulemakings',
    description:
      'Proposed, final, and interim rules, plus concept and interpretive releases, from the Securities and Exchange Commission.',
    category: 'independent',
    provider: 'sec.gov',
    icon: ChartCandlestick,
    // A few overviews run to hundreds of KB; the card shows three lines.
    selectCols:
      'rulemaking_id, file_number, title, left(overview, 600) AS overview, status, division_office, issue_date, rin, rule_url, comment_count',
    searchFields: ['title', 'file_number', 'rin'],
    tiebreak: 'rulemaking_id ASC',
    defaultSort: 'recent',
    sortOptions: [
      { key: 'recent', label: 'Recently issued', orderBy: 'issue_date DESC NULLS LAST' },
      { key: 'comments', label: 'Most comments', orderBy: 'comment_count DESC NULLS LAST' },
    ],
    filters: [
      {
        param: 'status',
        label: 'Status',
        field: 'status',
        options: options('All statuses', [
          'Proposed Rule',
          'Final Rule',
          'Interim Final Rule',
          'Concept Release',
          'Interpretive Release',
        ]),
      },
    ],
    recencyExpr: 'CAST(MAX(TRY_CAST(issue_date AS DATE)) AS VARCHAR)',
    toCard: (row) => ({
      id: row.rulemaking_id ?? '',
      chips: chips(plain(row.status), code(row.file_number), code(row.rin)),
      title: row.title || '(untitled rulemaking)',
      href: row.rule_url,
      body: row.overview,
      metaLeft: countLabel(row.comment_count, 'comment') ?? row.division_office,
      metaRight: dated('Issued', row.issue_date),
      linkLabel: 'sec.gov',
    }),
  },
  {
    key: 'sec-comments',
    table: 'sec_comments',
    label: 'SEC Comments',
    description:
      'Public comments, meeting memos, and form-letter tallies submitted on SEC rulemakings.',
    category: 'independent',
    provider: 'sec.gov',
    icon: Mail,
    selectCols:
      'comment_id, file_number, date_received, letter_type, commenter_name, submission_count, document_url',
    searchFields: ['commenter_name', 'file_number'],
    tiebreak: 'comment_id ASC',
    defaultSort: 'recent',
    sortOptions: [
      { key: 'recent', label: 'Recently received', orderBy: 'date_received DESC NULLS LAST' },
      {
        key: 'submissions',
        label: 'Most submissions',
        orderBy: 'submission_count DESC NULLS LAST',
      },
    ],
    filters: [
      {
        param: 'type',
        label: 'Type',
        field: 'letter_type',
        options: options('All types', [
          'Public Comment',
          'Meeting with SEC Officials',
          'Form Letter',
        ]),
      },
    ],
    recencyExpr: 'CAST(MAX(TRY_CAST(date_received AS DATE)) AS VARCHAR)',
    toCard: (row) => ({
      id: row.comment_id ?? '',
      chips: chips(plain(row.letter_type), code(row.file_number)),
      title: row.commenter_name || '(unnamed commenter)',
      href: row.document_url,
      metaLeft:
        Number(row.submission_count) > 1 ? countLabel(row.submission_count, 'submission') : null,
      metaRight: dated('Received', row.date_received),
      linkLabel: 'sec.gov',
    }),
  },

  // ── FDIC ────────────────────────────────────────────────────────────────
  {
    key: 'fdic-rulemakings',
    table: 'fdic_rulemakings',
    label: 'FDIC Rulemakings',
    description:
      'Federal Register publications from the Federal Deposit Insurance Corporation: rules, notices, guidance, and information collections.',
    category: 'independent',
    provider: 'fdic.gov',
    caveat: '2009 onward',
    icon: PiggyBank,
    selectCols:
      'publication_id, publication_date, title, summary, document_type, rin, fr_citation, fr_pdf_url, comment_end_date, extended_comment_end_date, comment_count',
    searchFields: ['title', 'summary', 'rin', 'fr_citation'],
    tiebreak: 'publication_id ASC',
    defaultSort: 'recent',
    sortOptions: [
      { key: 'recent', label: 'Recently published', orderBy: 'publication_date DESC NULLS LAST' },
      { key: 'comments', label: 'Most comments', orderBy: 'comment_count DESC NULLS LAST' },
    ],
    filters: [
      {
        param: 'type',
        label: 'Type',
        field: 'document_type',
        options: options('All types', [
          'Proposed Rule',
          'Final Rule',
          'Interim Final Rule',
          'Notice',
          'Information Collection Notice',
          'Guidance',
          'Request for Information',
        ]),
      },
    ],
    recencyExpr: 'CAST(MAX(TRY_CAST(publication_date AS DATE)) AS VARCHAR)',
    toCard: (row) => ({
      id: row.publication_id ?? '',
      chips: chips(plain(row.document_type), code(row.fr_citation), code(row.rin)),
      title: row.title || '(untitled publication)',
      href: row.fr_pdf_url,
      // The summary usually opens by repeating the title.
      body:
        (row.title && row.summary?.startsWith(row.title)
          ? row.summary.slice(row.title.length).trim()
          : row.summary) || null,
      metaLeft:
        countLabel(row.comment_count, 'comment') ??
        dated('Comments due', row.extended_comment_end_date ?? row.comment_end_date),
      metaRight: dated('Published', row.publication_date),
      linkLabel: 'Federal Register PDF',
    }),
  },
  {
    key: 'fdic-comments',
    table: 'fdic_comments',
    label: 'FDIC Comments',
    description: 'Public comments, meeting memos, and form-letter tallies on FDIC rulemakings.',
    category: 'independent',
    provider: 'fdic.gov',
    caveat: '2009 onward; comments carry no dates',
    icon: Mail,
    selectCols:
      'comment_id, publication_id, comment_type, commenter_name, submission_count, document_url',
    searchFields: ['commenter_name', 'publication_id'],
    tiebreak: 'comment_id ASC',
    // No comment date exists. Federal Register numbers start with the year, so
    // they order by rulemaking; 'fdic-…' placeholder IDs carry it after the prefix.
    defaultSort: 'rulemaking',
    sortOptions: [
      {
        key: 'rulemaking',
        label: 'Newest rulemaking',
        orderBy: "replace(publication_id, 'fdic-', '') DESC NULLS LAST",
      },
      {
        key: 'submissions',
        label: 'Most submissions',
        orderBy: 'submission_count DESC NULLS LAST',
      },
    ],
    filters: [
      {
        param: 'type',
        label: 'Type',
        field: 'comment_type',
        options: options('All types', ['Public Comment', 'Meeting Memorandum', 'Form Letter']),
      },
    ],
    recencyExpr: null,
    toCard: (row) => ({
      id: row.comment_id ?? '',
      chips: chips(
        plain(row.comment_type),
        // Placeholder IDs are internal hashes, not something a reader can use.
        row.publication_id?.startsWith('fdic-') ? null : code(row.publication_id),
      ),
      title: row.commenter_name || '(unnamed commenter)',
      href: row.document_url,
      metaLeft:
        Number(row.submission_count) > 1 ? countLabel(row.submission_count, 'submission') : null,
      linkLabel: 'fdic.gov',
    }),
  },

  // ── Federal Reserve ─────────────────────────────────────────────────────
  {
    key: 'frb-proposals',
    table: 'frb_proposals',
    label: 'Federal Reserve Proposals',
    description:
      'Rulemakings, information collections, and other proposals the Federal Reserve Board put out for public comment.',
    category: 'independent',
    provider: 'federalreserve.gov',
    caveat: 'Mostly 2019 onward',
    icon: Banknote,
    selectCols:
      'proposal_id, docket_number, title, proposal_type, abstract, closing_date, proposal_url, comment_count',
    searchFields: ['title', 'abstract', 'docket_number'],
    tiebreak: 'proposal_id ASC',
    defaultSort: 'closing',
    sortOptions: [
      { key: 'closing', label: 'Latest deadline', orderBy: 'closing_date DESC NULLS LAST' },
      { key: 'comments', label: 'Most comments', orderBy: 'comment_count DESC NULLS LAST' },
    ],
    filters: [
      {
        param: 'type',
        label: 'Type',
        field: 'proposal_type',
        options: [
          { value: '', label: 'All types' },
          { value: 'Rulemaking Proposal', label: 'Rulemaking' },
          { value: 'Information Collection Proposal', label: 'Information collection' },
          { value: 'System of Records Notice', label: 'System of records' },
          { value: 'Other Proposal', label: 'Other' },
        ],
      },
    ],
    // closing_date runs into the future, so it can't describe freshness.
    recencyExpr: 'CAST(MAX(TRY_CAST(latest_comment_date AS DATE)) AS VARCHAR)',
    toCard: (row) => ({
      id: row.proposal_id ?? '',
      chips: chips(plain(row.proposal_type), code(row.docket_number)),
      title: row.title || '(untitled proposal)',
      href: row.proposal_url,
      body: row.abstract,
      metaLeft: countLabel(row.comment_count, 'comment'),
      metaRight: dated('Comments due', row.closing_date),
      linkLabel: 'federalreserve.gov',
    }),
  },
  {
    key: 'frb-comments',
    table: 'frb_comments',
    label: 'Federal Reserve Comments',
    description: 'Public comments on Federal Reserve Board proposals.',
    category: 'independent',
    provider: 'federalreserve.gov',
    caveat: 'Mostly 2019 onward; one proposal (R-1884) holds most comments',
    icon: Mail,
    selectCols:
      'comment_id, proposal_id, commenter, organization, organization_type, comment_date, document_url',
    searchFields: ['commenter', 'organization', 'proposal_id'],
    tiebreak: 'comment_id ASC',
    defaultSort: 'recent',
    sortOptions: [
      { key: 'recent', label: 'Most recent', orderBy: 'comment_date DESC NULLS LAST' },
      { key: 'oldest', label: 'Oldest', orderBy: 'comment_date ASC NULLS LAST' },
    ],
    filters: [
      {
        param: 'from',
        label: 'From',
        field: 'organization',
        options: [
          { value: '', label: 'All commenters' },
          { value: 'org', label: 'Named organizations', where: 'organization IS NOT NULL' },
        ],
      },
    ],
    recencyExpr: 'CAST(MAX(TRY_CAST(comment_date AS DATE)) AS VARCHAR)',
    toCard: (row) => ({
      id: row.comment_id ?? '',
      chips: chips(plain(row.organization_type), code(row.proposal_id)),
      title: row.organization ?? row.commenter ?? '(unnamed commenter)',
      href: row.document_url,
      // `commenter` often reads "Organization, Person"; keep just the person.
      metaLeft: row.organization
        ? row.commenter?.replace(`${row.organization}, `, '') || null
        : null,
      metaRight: formatDate(row.comment_date),
      linkLabel: 'federalreserve.gov',
    }),
  },

  // ── FCC ─────────────────────────────────────────────────────────────────
  {
    key: 'fcc-proceedings',
    table: 'fcc_proceedings',
    label: 'FCC Proceedings',
    description:
      'Rulemakings and other dockets at the Federal Communications Commission, from its Electronic Comment Filing System.',
    category: 'independent',
    provider: 'FCC ECFS',
    icon: Antenna,
    selectCols:
      'name, description, bureau_name, rulemaking_or_docket, date_created, comment_end_date',
    searchFields: ['description', 'name', 'bureau_name'],
    tiebreak: 'name ASC',
    defaultSort: 'recent',
    sortOptions: [
      {
        key: 'recent',
        label: 'Recently opened',
        // Mixed timezone offsets, so lexical order isn't reliable.
        orderBy: 'TRY_CAST(date_created AS TIMESTAMP) DESC NULLS LAST',
      },
      {
        key: 'oldest',
        label: 'Oldest',
        orderBy: 'TRY_CAST(date_created AS TIMESTAMP) ASC NULLS LAST',
      },
    ],
    filters: [
      {
        param: 'type',
        label: 'Type',
        field: 'rulemaking_or_docket',
        options: [
          { value: '', label: 'All types' },
          { value: 'R', label: 'Rulemaking' },
          { value: 'D', label: 'Docket' },
        ],
      },
    ],
    recencyExpr: 'CAST(MAX(TRY_CAST(date_created AS TIMESTAMP)) AS VARCHAR)',
    toCard: (row) => ({
      id: row.name ?? '',
      chips: chips(
        plain(
          row.rulemaking_or_docket === 'R'
            ? 'Rulemaking'
            : row.rulemaking_or_docket === 'D'
              ? 'Docket'
              : null,
        ),
        code(row.name),
      ),
      title: row.description || '(untitled proceeding)',
      href: fccDocketUrl(row.name),
      metaLeft: row.bureau_name,
      metaRight: dated('Opened', row.date_created),
      linkLabel: 'fcc.gov',
    }),
  },
  {
    key: 'fcc-filings',
    table: 'fcc_filings',
    label: 'FCC Filings',
    description:
      'Comments, replies, ex parte notices, and other filings in FCC proceedings.',
    category: 'independent',
    provider: 'FCC ECFS',
    caveat: 'Filings from June 30, 2026 onward',
    icon: FileText,
    selectCols:
      'id_submission, proceeding_names_json, submission_type, date_received, filers_json, lawfirms_json, filing_url',
    searchFields: ['filers_json', 'proceeding_names_json', 'lawfirms_json'],
    tiebreak: 'id_submission ASC',
    defaultSort: 'recent',
    sortOptions: [
      {
        key: 'recent',
        label: 'Recently received',
        orderBy: 'TRY_CAST(date_received AS TIMESTAMP) DESC NULLS LAST',
      },
    ],
    filters: [
      {
        param: 'type',
        label: 'Type',
        field: 'submission_type',
        options: [
          { value: '', label: 'All types' },
          { value: 'COMMENT', label: 'Comment' },
          { value: 'REPLY TO COMMENTS', label: 'Reply to comments' },
          { value: 'NOTICE OF EXPARTE', label: 'Notice of ex parte' },
          { value: 'LETTER', label: 'Letter' },
          { value: 'PUBLIC NOTICE', label: 'Public notice' },
        ],
      },
      {
        param: 'form',
        label: 'Form',
        field: 'express_comment',
        options: [
          { value: '', label: 'Standard and express' },
          { value: '0', label: 'Standard filings' },
          { value: '1', label: 'Express comments' },
        ],
      },
    ],
    recencyExpr: 'CAST(MAX(TRY_CAST(date_received AS TIMESTAMP)) AS VARCHAR)',
    toCard: (row) => {
      const lawFirms = jsonStrings(row.lawfirms_json).filter((f) => !/^pro se$/i.test(f));
      return {
        id: row.id_submission ?? '',
        chips: chips(
          plain(sentenceCase(row.submission_type)?.replace(/exparte/, 'ex parte') ?? null),
          code(summarizeList(jsonStrings(row.proceeding_names_json))),
        ),
        title: summarizeList(jsonStrings(row.filers_json)) ?? '(unnamed filer)',
        href: row.filing_url,
        metaLeft: lawFirms.length > 0 ? `via ${summarizeList(lawFirms)}` : null,
        metaRight: dated('Received', row.date_received),
        linkLabel: 'fcc.gov',
      };
    },
  },

  // ── PCAOB ───────────────────────────────────────────────────────────────
  {
    key: 'pcaob-rulemakings',
    table: 'pcaob_rulemakings',
    label: 'PCAOB Rulemakings',
    description:
      'Audit-oversight rulemaking dockets from the Public Company Accounting Oversight Board since 2003.',
    category: 'independent',
    provider: 'pcaobus.org',
    icon: BadgeCheck,
    selectCols:
      'docket_id, docket_number, title, status, release_numbers_json, latest_release_date, docket_url, comment_count',
    searchFields: ['title', 'docket_number', 'release_numbers_json'],
    tiebreak: 'docket_id ASC',
    defaultSort: 'recent',
    sortOptions: [
      { key: 'recent', label: 'Latest release', orderBy: 'latest_release_date DESC NULLS LAST' },
      { key: 'comments', label: 'Most comments', orderBy: 'comment_count DESC NULLS LAST' },
    ],
    filters: [
      {
        param: 'status',
        label: 'Status',
        field: 'status',
        options: options('All statuses', [
          'Comment Period Open',
          'Comment Period Closed',
          'Approved by SEC',
          'Adopted, Withdrawn',
        ]),
      },
    ],
    recencyExpr: 'CAST(MAX(TRY_CAST(latest_release_date AS DATE)) AS VARCHAR)',
    toCard: (row) => ({
      id: row.docket_id ?? '',
      chips: chips(
        row.status === 'Comment Period Open' ? accent(row.status) : plain(row.status),
        code(row.docket_number ? `Docket ${row.docket_number}` : null),
      ),
      title: row.title || '(untitled docket)',
      href: row.docket_url,
      body: jsonStrings(row.release_numbers_json).length
        ? `Releases: ${jsonStrings(row.release_numbers_json).join(', ')}`
        : null,
      metaLeft: countLabel(row.comment_count, 'comment'),
      metaRight: dated('Latest release', row.latest_release_date),
      linkLabel: 'pcaobus.org',
    }),
  },
  {
    key: 'pcaob-comments',
    table: 'pcaob_comments',
    label: 'PCAOB Comments',
    description: 'Comment letters and public meeting statements on PCAOB rulemakings since 2003.',
    category: 'independent',
    provider: 'pcaobus.org',
    icon: Mail,
    selectCols:
      'comment_id, docket_number, comment_round, author, organization, comment_date, document_url',
    searchFields: ['author', 'organization', 'docket_number'],
    tiebreak: 'comment_id ASC',
    defaultSort: 'recent',
    sortOptions: [
      { key: 'recent', label: 'Most recent', orderBy: 'comment_date DESC NULLS LAST' },
      { key: 'oldest', label: 'Oldest', orderBy: 'comment_date ASC NULLS LAST' },
    ],
    filters: [
      {
        param: 'type',
        label: 'Type',
        field: 'comment_round',
        options: [
          { value: '', label: 'All types' },
          {
            value: 'Comment Letters',
            label: 'Comment letters',
            // comment_round names the comment period, so letters are every round
            // except the meeting statements.
            where: "comment_round IS DISTINCT FROM 'Public Meeting Statements'",
          },
          { value: 'Public Meeting Statements', label: 'Public meeting statements' },
        ],
      },
    ],
    recencyExpr: 'CAST(MAX(TRY_CAST(comment_date AS DATE)) AS VARCHAR)',
    toCard: (row) => ({
      id: row.comment_id ?? '',
      chips: chips(
        plain(row.comment_round),
        code(row.docket_number ? `Docket ${row.docket_number}` : null),
      ),
      title: row.organization ?? row.author ?? '(unnamed commenter)',
      href: row.document_url,
      metaLeft: row.organization ? row.author : null,
      metaRight: formatDate(row.comment_date),
      linkLabel: 'pcaobus.org',
    }),
  },

  // ── FEC ─────────────────────────────────────────────────────────────────
  {
    key: 'fec-rulemakings',
    table: 'fec_rulemakings',
    label: 'FEC Rulemakings',
    description: 'Campaign-finance rulemakings and petitions at the Federal Election Commission since 1989.',
    category: 'independent',
    provider: 'OpenFEC',
    icon: Vote,
    selectCols:
      'rm_id, rm_no, rm_number, rm_name, cfr_parts_json, fr_citations_json, last_updated, rulemaking_url, document_count, comment_count',
    searchFields: ['rm_name', 'rm_number', 'cfr_parts_json'],
    tiebreak: 'rm_id DESC',
    defaultSort: 'newest',
    sortOptions: [
      { key: 'newest', label: 'Newest', orderBy: 'rm_no DESC NULLS LAST' },
      { key: 'updated', label: 'Recently updated', orderBy: 'last_updated DESC NULLS LAST' },
      { key: 'comments', label: 'Most comments', orderBy: 'comment_count DESC NULLS LAST' },
    ],
    filters: [],
    recencyExpr: 'CAST(MAX(TRY_CAST(last_updated AS TIMESTAMP)) AS VARCHAR)',
    toCard: (row) => ({
      id: row.rm_id ?? '',
      chips: chips(
        code(row.rm_number),
        plain(summarizeList(jsonStrings(row.cfr_parts_json))),
        code(summarizeList(jsonStrings(row.fr_citations_json), 1)),
      ),
      title: row.rm_name || '(untitled rulemaking)',
      href: row.rulemaking_url,
      metaLeft:
        [countLabel(row.document_count, 'document'), countLabel(row.comment_count, 'comment')]
          .filter(Boolean)
          .join(' · ') || null,
      metaRight: dated('Updated', row.last_updated),
      linkLabel: 'fec.gov',
    }),
  },
  {
    key: 'fec-rulemaking-documents',
    table: 'fec_rulemaking_documents',
    label: 'FEC Rulemaking Documents',
    description:
      'Every document in FEC rulemaking dockets: public comments, notices, hearing transcripts, and Commission votes.',
    category: 'independent',
    provider: 'OpenFEC',
    icon: FileText,
    selectCols:
      'doc_id, rm_no, doc_date, doc_category_label, doc_type_label, filename, document_url',
    searchFields: ['filename', 'doc_type_label', 'rm_no'],
    tiebreak: 'doc_id DESC',
    defaultSort: 'recent',
    sortOptions: [
      { key: 'recent', label: 'Most recent', orderBy: 'doc_date DESC NULLS LAST' },
      { key: 'oldest', label: 'Oldest', orderBy: 'doc_date ASC NULLS LAST' },
    ],
    filters: [
      {
        param: 'category',
        label: 'Category',
        field: 'doc_category_label',
        options: [
          ...options('All categories', [
            'Comments and Ex Parte Communications',
            'Federal Register Document',
            'Commencing Document',
            'Hearing',
            'Open Meeting',
            'Agenda Document',
            'Votes',
          ]),
          // Narrower than the FEC's own category, which also holds ex parte memos.
          { value: 'Public Comments', label: 'Public comments only', where: 'is_public_comment' },
        ],
      },
    ],
    recencyExpr: 'CAST(MAX(TRY_CAST(doc_date AS DATE)) AS VARCHAR)',
    toCard: (row) => ({
      id: row.doc_id ?? '',
      chips: chips(plain(row.doc_category_label), code(row.rm_no ? `REG ${row.rm_no}` : null)),
      // Uploaded comments are named with underscores for spaces.
      title: row.filename?.replace(/_/g, ' ') || '(untitled document)',
      href: row.document_url,
      metaLeft: row.doc_type_label,
      metaRight: formatDate(row.doc_date),
      linkLabel: 'fec.gov',
    }),
  },

  // ── Copyright Royalty Board ─────────────────────────────────────────────
  {
    key: 'crb-proceedings',
    table: 'crb_proceedings',
    label: 'Copyright Royalty Board Proceedings',
    description:
      'Royalty rate-setting, distribution, audit, and rulemaking cases at the Copyright Royalty Board and its predecessors since 1978.',
    category: 'independent',
    provider: 'app.crb.gov',
    icon: Disc3,
    selectCols:
      'docket_number, caption, short_name, proceeding_type, status, latest_filing_date, filing_count, case_url',
    searchFields: ['caption', 'short_name', 'docket_number'],
    tiebreak: 'docket_number ASC',
    defaultSort: 'recent',
    sortOptions: [
      { key: 'recent', label: 'Latest filing', orderBy: 'latest_filing_date DESC NULLS LAST' },
      { key: 'filings', label: 'Most filings', orderBy: 'filing_count DESC NULLS LAST' },
    ],
    filters: [
      {
        param: 'status',
        label: 'Status',
        field: 'status',
        options: options('All statuses', ['Open', 'Inactive', 'Archived']),
      },
      {
        param: 'type',
        label: 'Type',
        field: 'proceeding_type',
        options: options('All types', [
          'Rate Setting',
          'Distribution',
          'Distribution - DART',
          'Cost of Living Adjustment',
          'Audit',
          'Rulemaking',
        ]),
      },
    ],
    recencyExpr: 'CAST(MAX(TRY_CAST(latest_filing_date AS DATE)) AS VARCHAR)',
    toCard: (row) => ({
      id: row.docket_number ?? '',
      chips: chips(
        row.status === 'Open' ? accent(row.status) : plain(row.status),
        plain(row.proceeding_type),
        code(row.docket_number),
      ),
      title: row.caption ?? row.short_name ?? '(untitled proceeding)',
      href: row.case_url,
      metaLeft: countLabel(row.filing_count, 'filing'),
      metaRight: dated('Latest filing', row.latest_filing_date),
      linkLabel: 'app.crb.gov',
    }),
  },
  {
    key: 'crb-filings',
    table: 'crb_filings',
    label: 'Copyright Royalty Board Filings',
    description:
      'Orders, motions, comments, and testimony filed in Copyright Royalty Board proceedings.',
    category: 'independent',
    provider: 'app.crb.gov',
    caveat: 'Restricted filings are listed without a document link',
    icon: FileText,
    // 1900-01-01 is the portal's "no date" placeholder.
    selectCols: `doc_id, docket_number, title, filing_type, party, document_url, text_extraction_status,
      NULLIF(filing_date, '1900-01-01') AS filed_on`,
    searchFields: ['title', 'party', 'docket_number'],
    tiebreak: 'doc_id DESC',
    defaultSort: 'recent',
    sortOptions: [
      { key: 'recent', label: 'Recently filed', orderBy: 'filed_on DESC NULLS LAST' },
      { key: 'oldest', label: 'Oldest', orderBy: 'filed_on ASC NULLS LAST' },
    ],
    filters: [
      {
        param: 'type',
        label: 'Type',
        field: 'filing_type',
        options: options('All types', [
          'Order',
          'Motion',
          'Comment',
          'Notice',
          'Reply',
          'Response in Opposition',
          'Petition to Participate',
          'Written Direct Statement',
          'Written Rebuttal Statement',
        ]),
      },
    ],
    recencyExpr: 'CAST(MAX(TRY_CAST(filing_date AS DATE)) AS VARCHAR)',
    toCard: (row) => ({
      id: row.doc_id ?? '',
      chips: chips(
        plain(row.filing_type),
        row.text_extraction_status === 'restricted' ? plain('Restricted') : null,
        code(row.docket_number),
      ),
      title: row.title || '(untitled filing)',
      href: row.document_url,
      metaLeft: row.party,
      metaRight: dated('Filed', row.filed_on),
      linkLabel: 'app.crb.gov',
    }),
  },
];
