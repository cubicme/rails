// Values shared by the dashboard server and its tab. Every external value is parsed into one of these
// at the boundary that receives it; inside, the brands keep IDs of different kinds apart.

declare const brand: unique symbol;
type Brand<T, B extends string> = T & { readonly [brand]: B };

/** Jira site host, such as ajdigital.atlassian.net. */
export type Site = Brand<string, 'Site'>;
/** Jira's numeric issue ID, as the string Jira returns. */
export type IssueId = Brand<string, 'IssueId'>;
/** Jira issue key, such as UMP-123. */
export type IssueKey = Brand<string, 'IssueKey'>;
/** Opaque continuation a provider returned with a page. */
export type Cursor = Brand<string, 'Cursor'>;
/** Atlassian account ID. Server only: the tab sees an AccountTag instead. */
export type AccountId = Brand<string, 'AccountId'>;
/** Opaque digest of site and account. Two owners differ when either part differs. */
export type AccountTag = Brand<string, 'AccountTag'>;
/** A query the server composed. Never taken from a client. */
export type Jql = Brand<string, 'Jql'>;
/** Jira project key, such as UMP. */
export type ProjectKey = Brand<string, 'ProjectKey'>;
export type ContextId = Brand<string, 'ContextId'>;
export type WorkflowId = Brand<string, 'WorkflowId'>;

export interface Ticket {
  site: Site;
  id: IssueId;
  key: IssueKey;
  summary: string;
  /** Status name as Jira shows it. Visibility is decided by category and resolution, never by this. */
  status: string;
  /** ISO instant in UTC. */
  created: string;
  /** ISO instant in UTC. */
  updated: string;
}

export interface Project {
  key: ProjectKey;
  name: string;
}

/**
 * Which issues a view covers. A board scope is always storable. The reader serves it only for a board that
 * is available (REST credentials set and the ID in JIRA_VERIFIED_BOARDS, design D5), else `board_unavailable`.
 */
export type Scope = { kind: 'all' } | { kind: 'projects'; keys: ProjectKey[] } | { kind: 'board'; boardId: number; boardName: string };
export type Relationship = 'creator' | 'assignee' | 'unassigned';
export type SortField = 'created' | 'updated';

/** What a view asks for, in the dashboard's own terms. The reader translates it; a client never sends JQL. */
export interface IssueQuery {
  scope: Scope;
  relationship: Relationship;
  sort: SortField;
  /** Hide the Done category and issues with a resolution. */
  hideFinished: boolean;
}

/**
 * One page of tickets. `next` continues the same query from where this page ended: the reader's closure
 * holds the composed query and the cursor together, so a cursor can never be used with another query.
 */
export interface IssuePage {
  items: Ticket[];
  /** Absent on the last page. */
  next?: (signal?: AbortSignal) => Promise<IssuePage>;
}

/** Why a board cannot be chosen or read. Credentials are checked first. */
export type BoardReason = 'no_credentials' | 'not_verified';

/** A Jira Software board. `available` is decided by the dashboard's settings alone, never by the board's type. */
export interface Board {
  id: number;
  name: string;
  type: string;
  projectKey?: ProjectKey;
  available: boolean;
  /** Present exactly when `available` is false. */
  reason?: BoardReason;
}

export interface Identity {
  site: Site;
  accountId: AccountId;
  tag: AccountTag;
}

/** Jira reads, and no writes. The adapter alone turns an IssueQuery into Jira's query language. */
export interface JiraReader {
  identity(signal?: AbortSignal): Promise<Identity>;
  /** Every project the account can browse. */
  projects(signal?: AbortSignal): Promise<Project[]>;
  /** Every board the account can see, each with whether it can be read. */
  boards(signal?: AbortSignal): Promise<Board[]>;
  /** The first page. Later pages come from `next`. */
  search(query: IssueQuery, signal?: AbortSignal): Promise<IssuePage>;
}

export type RailsList = 'contexts' | 'workflows';
export type Operation = 'identity' | 'projects' | 'boards' | 'search' | RailsList;

export type FailureCode =
  | 'cli_missing'
  | 'signed_out'
  | 'forbidden'
  | 'throttled'
  | 'offline'
  | 'timeout'
  | 'malformed'
  | 'account_changed'
  /** A selected project is not visible to the account: Jira would answer that with an empty page. */
  | 'scope_unavailable'
  /** The board scope cannot be read: its membership is not verified, so no list is better than a wrong one. */
  | 'board_unavailable'
  /** The REST credentials belong to another Jira account than the twg login. */
  | 'account_mismatch'
  | 'failed';

/**
 * A read that failed. It carries only fixed tokens and a delay, so logging or returning it can never
 * leak a credential, a profile field or ticket text.
 */
export class Failure extends Error {
  constructor(
    readonly operation: Operation,
    readonly code: FailureCode,
    readonly retryAfterSeconds?: number,
  ) {
    super(`${operation} ${code}`);
    this.name = 'Failure';
  }
}

const KEY = /^[A-Z][A-Z0-9_]*-[1-9][0-9]*$/;
const PROJECT_KEY = /^[A-Z][A-Z0-9_]{0,49}$/;
/** Rails' context, workflow and run IDs, and the IDs of a launch. */
export const RAILS_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** The longest note a launch may carry, in characters. The tab limits its field to this and the server refuses more. */
export const MAX_NOTE_CHARS = 20_000;
const ISSUE_ID = /^[1-9][0-9]{0,18}$/;
const CURSOR = /^[A-Za-z0-9+/=_-]{1,4096}$/;

/** A fresh identity that is not the expected account is a changed login. */
export function requireAccount(identity: Identity, expected: AccountTag): Identity {
  if (identity.tag !== expected) throw new Failure('identity', 'account_changed');
  return identity;
}

export const parseIssueKey = (v: unknown): IssueKey | undefined =>
  typeof v === 'string' && KEY.test(v) ? (v as IssueKey) : undefined;
export const parseProjectKey = (v: unknown): ProjectKey | undefined =>
  typeof v === 'string' && PROJECT_KEY.test(v) ? (v as ProjectKey) : undefined;
export const parseIssueId = (v: unknown): IssueId | undefined =>
  typeof v === 'string' && ISSUE_ID.test(v) ? (v as IssueId) : undefined;
export const parseCursor = (v: unknown): Cursor | undefined =>
  typeof v === 'string' && CURSOR.test(v) ? (v as Cursor) : undefined;

/** The canonical browse URL, the only Jira address the dashboard hands on. */
export const browseUrl = (site: Site, key: IssueKey): string => `https://${site}/browse/${key}`;

/** The request text of a run: the ticket's URL, then a blank line and the note when the trimmed note is not empty. */
export function composeRequest(site: Site, key: IssueKey, note: string): string {
  const trimmed = note.trim();
  return trimmed === '' ? browseUrl(site, key) : `${browseUrl(site, key)}\n\n${trimmed}`;
}

/** What `POST /api/runs` is sent. Nothing else is: a run starts with the workflow's own defaults. */
export interface StartInput {
  contextId: string;
  workflowId: string;
  request: string;
}

/**
 * What a start came to, from what the dashboard could observe.
 *  - `started`: Rails answered 201 with a run ID.
 *  - `rejected`: Rails answered 4xx, which it raises before it stores a run. Nothing was started.
 *  - `offline`: the connection was never made. Nothing was sent.
 *  - `unconfirmed`: the request may have reached Rails and no usable answer came back. A run may exist.
 */
export type Outcome =
  | { kind: 'started'; runId: string; runUrl: string }
  | { kind: 'rejected'; status: number; message: string; problems: string[] }
  | { kind: 'offline' }
  | { kind: 'unconfirmed'; message?: string };
