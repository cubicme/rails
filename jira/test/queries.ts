// Queries and a reader factory shared by the adapter tests.

import type { IssueQuery, ProjectKey } from '../src/domain';
import { parseConfig } from '../src/server/config';
import { createTwgReader, type ReaderOptions } from '../src/server/twg';
import type { FakeTwg } from './fakeTwg';

/** The default view. Its scope needs the project list, so a fake for it must answer `jira space query` (world). */
export const UMP_CREATED: IssueQuery = { scope: { kind: 'projects', keys: ['UMP'] as ProjectKey[] }, relationship: 'creator', sort: 'created', hideFinished: true };
/** The same relationship across all projects: no scope read, so the fake needs to answer only the search. */
export const ALL_CREATED: IssueQuery = { ...UMP_CREATED, scope: { kind: 'all' } };

export function reader(fake: FakeTwg, options?: ReaderOptions, env: Record<string, string> = {}) {
  return createTwgReader(parseConfig({ HOME: '/home/fictional', TWG_PATH: fake.path, ...env }), options);
}
