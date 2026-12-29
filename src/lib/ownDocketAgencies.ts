/**
 * Agencies that run their own dockets instead of using regulations.gov.
 *
 * The regulations.gov corpus has no dockets or comments for them, so the
 * Agencies directory, `/sr/:code`, and their docket pages read from the agency's
 * own source tables (see lib/sources/independentSources.ts). The pipeline also
 * adds their dockets to the feed and the search index.
 */
export interface OwnDocketAgency {
  /** Registry key of the rulemakings source; every row counts as one docket. */
  rulemakings: string;
  /** What a rulemakings row is called, plural, e.g. "proceedings". */
  rulemakingsLabel: string;
  /** Column holding the agency's own docket id, the part after `CODE-` in ours. */
  idColumn: string;
  /** Registry key of the comments/filings source. */
  comments: string;
  /** Column on the comments source naming the docket(s) a comment is on. */
  commentsIdColumn: string;
  /** True when `commentsIdColumn` is a JSON array: FCC filings can span dockets. */
  commentsIdIsList?: boolean;
  /** Heading for the recent-comments panel. */
  commentsLabel: string;
  /**
   * SQL predicate keeping only public comments, for tables that also hold
   * meeting memos, orders, motions, and the like. Omit when every row counts.
   */
  commentsWhere?: string;
  /** Filter pre-applied on the comments source page and panel. */
  commentsFilter?: { param: string; value: string };
  /** Label for the comment count when it doesn't cover the agency's history. */
  commentsStatLabel?: string;
}

export const OWN_DOCKET_AGENCIES: Record<string, OwnDocketAgency> = {
  SEC: {
    rulemakings: 'sec-rulemakings',
    rulemakingsLabel: 'rulemakings',
    idColumn: 'rulemaking_id',
    comments: 'sec-comments',
    commentsIdColumn: 'rulemaking_id',
    commentsLabel: 'Recent comments',
    commentsWhere: "letter_type IN ('Public Comment', 'Form Letter')",
    commentsFilter: { param: 'type', value: 'Public Comment' },
  },
  FDIC: {
    rulemakings: 'fdic-rulemakings',
    rulemakingsLabel: 'publications',
    idColumn: 'publication_id',
    comments: 'fdic-comments',
    commentsIdColumn: 'publication_id',
    // The table has no comment dates; rows are ordered by rulemaking.
    commentsLabel: 'Comments on the newest rulemakings',
    commentsWhere: "comment_type IN ('Public Comment', 'Form Letter')",
    commentsFilter: { param: 'type', value: 'Public Comment' },
  },
  FRS: {
    rulemakings: 'frb-proposals',
    rulemakingsLabel: 'proposals',
    idColumn: 'proposal_id',
    comments: 'frb-comments',
    commentsIdColumn: 'proposal_id',
    commentsLabel: 'Recent comments',
  },
  FCC: {
    rulemakings: 'fcc-proceedings',
    rulemakingsLabel: 'proceedings',
    idColumn: 'name',
    comments: 'fcc-filings',
    commentsIdColumn: 'proceeding_names_json',
    commentsIdIsList: true,
    commentsLabel: 'Recent comments',
    commentsWhere: "submission_type IN ('COMMENT', 'REPLY TO COMMENTS')",
    commentsFilter: { param: 'type', value: 'COMMENT' },
    commentsStatLabel: 'comments since Jun 30, 2026',
  },
  PCAOB: {
    rulemakings: 'pcaob-rulemakings',
    rulemakingsLabel: 'rulemakings',
    idColumn: 'docket_id',
    comments: 'pcaob-comments',
    commentsIdColumn: 'docket_id',
    commentsLabel: 'Recent comments',
    commentsWhere: "comment_round IS DISTINCT FROM 'Public Meeting Statements'",
    commentsFilter: { param: 'type', value: 'Comment Letters' },
  },
  FEC: {
    rulemakings: 'fec-rulemakings',
    rulemakingsLabel: 'rulemakings',
    idColumn: 'rm_no',
    comments: 'fec-rulemaking-documents',
    commentsIdColumn: 'rm_no',
    commentsLabel: 'Recent comments',
    commentsWhere: 'is_public_comment',
    commentsFilter: { param: 'category', value: 'Public Comments' },
  },
  CRB: {
    rulemakings: 'crb-proceedings',
    rulemakingsLabel: 'proceedings',
    idColumn: 'docket_number',
    comments: 'crb-filings',
    commentsIdColumn: 'docket_number',
    commentsLabel: 'Recent comments',
    commentsWhere: "filing_type IN ('Comment', 'Comment - Reply')",
    commentsFilter: { param: 'type', value: 'Comment' },
  },
};

export const OWN_DOCKET_CODES = Object.keys(OWN_DOCKET_AGENCIES);

export function getOwnDocketAgency(code: string): OwnDocketAgency | undefined {
  const upper = code.toUpperCase();
  return Object.hasOwn(OWN_DOCKET_AGENCIES, upper) ? OWN_DOCKET_AGENCIES[upper] : undefined;
}

/**
 * The agency's own id inside one of our docket ids: `SEC-S7-2026-20` → `S7-2026-20`.
 * Null when the id doesn't belong to the agency.
 */
export function nativeDocketId(code: string, docketId: string): string | null {
  const prefix = `${code.toUpperCase()}-`;
  const upper = docketId.toUpperCase();
  return upper.startsWith(prefix) && upper.length > prefix.length ? upper.slice(prefix.length) : null;
}

/**
 * SQL that puts a native id column in the form our docket ids use. Must match
 * `_docket_id` in the pipeline's transforms/own_docket_agencies.py.
 */
export function nativeIdSql(column: string): string {
  return `upper(replace(${column}, '/', '-'))`;
}
