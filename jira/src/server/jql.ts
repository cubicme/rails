// The only place where a view's controls become Jira's query language. Every value is validated or
// fixed, and project keys are always quoted, so a key that is also a JQL word cannot change the query.

import { parseProjectKey, type IssueQuery, type Jql, type Scope } from '../domain';

const HIDE_FINISHED = 'statusCategory != Done AND resolution IS EMPTY';

const RELATIONSHIP = {
  creator: 'creator = currentUser()',
  assignee: 'assignee = currentUser()',
  unassigned: 'assignee IS EMPTY',
} as const;

/** `project = "UMP"`, `project IN ("UMP", "AJNOW")`, or no clause for every project. */
function projectClause(scope: Scope): string | undefined {
  if (scope.kind === 'all') return undefined;
  // Board membership is not a query clause (design D5): the reader refuses the scope before it gets here.
  if (scope.kind === 'board') throw new RangeError('a board scope has no query text');
  const keys = scope.keys.map((key) => {
    if (parseProjectKey(key) === undefined) throw new RangeError('invalid project key');
    return `"${key}"`;
  });
  if (keys.length === 0) throw new RangeError('no project selected');
  return keys.length === 1 ? `project = ${keys[0]}` : `project IN (${keys.join(', ')})`;
}

function compose(clauses: Array<string | undefined>, query: IssueQuery): Jql {
  const order = query.sort === 'created' ? 'created' : 'updated';
  return `${clauses.filter((c) => c !== undefined).join(' AND ')} ORDER BY ${order} DESC, key DESC` as Jql;
}

export function toJql(query: IssueQuery): Jql {
  return compose([projectClause(query.scope), RELATIONSHIP[query.relationship], query.hideFinished ? HIDE_FINISHED : undefined], query);
}

/**
 * The query text sent to a board's own issue list. Membership is Jira's: the endpoint lists the board's
 * issues, so there is no project clause. It is a separate function so that a board query can never be
 * answered by the project-wide search (toJql refuses a board scope).
 */
export function toBoardJql(query: IssueQuery): Jql {
  if (query.scope.kind !== 'board' || query.relationship !== 'unassigned') throw new RangeError('not a board query');
  return compose([RELATIONSHIP.unassigned, query.hideFinished ? HIDE_FINISHED : undefined], query);
}
