import { describe, expect, it } from 'vitest';

import { getAgencyInfo, getAllKnownAgenciesByDept, UNGROUPED_DEPT } from './agencyMetadata';
import { getOwnDocketAgency, OWN_DOCKET_AGENCIES } from './ownDocketAgencies';
import { getSource } from './sources/registry';

describe('own-docket agencies', () => {
  const groups = getAllKnownAgenciesByDept();

  it.each(Object.entries(OWN_DOCKET_AGENCIES))('%s is fully wired', (code, own) => {
    // Listed in the directory, under a real grouping, with a real name.
    const group = groups.find((g) => g.agencies.some((a) => a.code === code));
    expect(group).toBeDefined();
    expect(group!.dept).not.toBe(UNGROUPED_DEPT);
    expect(getAgencyInfo(code).name).not.toBe(code);

    // Both sources exist, and the preset filter is one the source declares.
    expect(getSource(own.rulemakings)).toBeDefined();
    const comments = getSource(own.comments);
    expect(comments).toBeDefined();
    if (own.commentsFilter) {
      const filter = comments!.filters.find((f) => f.param === own.commentsFilter!.param);
      expect(filter?.options.some((o) => o.value === own.commentsFilter!.value)).toBe(true);
    }
  });

  it('looks codes up case-insensitively and ignores everyone else', () => {
    expect(getOwnDocketAgency('sec')).toBe(OWN_DOCKET_AGENCIES.SEC);
    expect(getOwnDocketAgency('EPA')).toBeUndefined();
    expect(getOwnDocketAgency('constructor')).toBeUndefined();
  });
});
