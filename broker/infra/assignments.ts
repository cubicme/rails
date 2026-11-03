// Kept assignments in sqlite (the built-in node:sqlite module), at data/broker/broker.sqlite.
//
// One table. Each row holds the whole AssignmentRecord as JSON in `record`; `key` and
// `assignment_id` are columns of their own so sqlite itself refuses a second row with the same key
// or the same id (UNIQUE). A `none` answer has no id, so its `assignment_id` is null; sqlite lets
// any number of rows have a null there. `rowid` is declared, so the insertion order it keeps
// survives a VACUUM, and `list` is newest first by it.
//
// node:sqlite is synchronous. The methods are async because the port is; a sync call inside an
// async function runs to its end before anything else, so a read-and-write such as `setReport`
// can never interleave with another call.

import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AssignmentRecord } from '../../shared/broker';
import type { AssignmentStore } from '../application/ports';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS assignments (
  rowid         INTEGER PRIMARY KEY,
  key           TEXT UNIQUE NOT NULL,
  assignment_id TEXT UNIQUE,
  requested_at  TEXT NOT NULL,
  record        TEXT NOT NULL
)`;

/** sqlite's extended result code for a broken UNIQUE constraint. */
const SQLITE_CONSTRAINT_UNIQUE = 2067;

/**
 * Opens (or creates) the database at `file`: its directory and the table are created when they do
 * not exist yet. `':memory:'` keeps everything in memory, for tests.
 */
export function createAssignmentStore(file: string): AssignmentStore {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(SCHEMA);

  const insert = db.prepare(
    'INSERT INTO assignments (key, assignment_id, requested_at, record) VALUES (?, ?, ?, ?)',
  );
  const selectByKey = db.prepare('SELECT record FROM assignments WHERE key = ?');
  const selectById = db.prepare('SELECT record FROM assignments WHERE assignment_id = ?');
  const updateRecord = db.prepare('UPDATE assignments SET record = ? WHERE assignment_id = ?');
  const selectNewest = db.prepare('SELECT record FROM assignments ORDER BY rowid DESC LIMIT ?');
  // Times are compared as instants: strftime writes each one the way toISOString does (UTC, with
  // milliseconds), so a time with an offset or without milliseconds still sorts where it belongs.
  // A record without a report gives NULL, and NULL passes neither comparison. No index: a full scan
  // of 50,000 records takes about 60 ms, and the broker keeps a few dozen a day.
  const finishedAt = `strftime('%Y-%m-%dT%H:%M:%fZ', json_extract(record, '$.report.finishedAt'))`;
  const param = `strftime('%Y-%m-%dT%H:%M:%fZ', ?)`;
  const selectReportedBetween = db.prepare(
    `SELECT record FROM assignments WHERE ${finishedAt} >= ${param} AND ${finishedAt} < ${param}`,
  );

  return {
    async byKey(key) {
      return recordOf(selectByKey.get(key));
    },

    async byId(assignmentId) {
      return recordOf(selectById.get(assignmentId));
    },

    async add(record) {
      const id = idOf(record);
      try {
        insert.run(record.key, id ?? null, record.requestedAt, JSON.stringify(record));
      } catch (err) {
        throw renamed(err, record.key, id);
      }
    },

    async setReport(assignmentId, report) {
      const record = recordOf(selectById.get(assignmentId));
      if (!record) return false;
      record.report = report;
      updateRecord.run(JSON.stringify(record), assignmentId);
      return true;
    },

    async list(limit) {
      // sqlite reads a negative LIMIT as "no limit", so it is clamped here.
      const rows = Number.isNaN(limit) ? 0 : Math.min(Math.max(0, Math.trunc(limit)), Number.MAX_SAFE_INTEGER);
      return selectNewest.all(rows).map((row) => parse(row.record));
    },

    async reportedBetween(since, until) {
      return selectReportedBetween.all(since, until).map((row) => parse(row.record));
    },
  };
}

/** Only a runner has an id; a `none` answer is found by its key. */
function idOf(record: AssignmentRecord): string | undefined {
  return record.assignment.kind === 'runner' ? record.assignment.runner.assignmentId : undefined;
}

function recordOf(row: Record<string, unknown> | undefined): AssignmentRecord | undefined {
  return row ? parse(row.record) : undefined;
}

function parse(json: unknown): AssignmentRecord {
  return JSON.parse(String(json)) as AssignmentRecord;
}

/** A broken UNIQUE constraint becomes an error that says which key or id is already stored. */
function renamed(err: unknown, key: string, id: string | undefined): unknown {
  const e = err as { errcode?: unknown; message?: unknown };
  if (e?.errcode !== SQLITE_CONSTRAINT_UNIQUE || typeof e.message !== 'string') return err;
  if (e.message.endsWith('assignments.key')) return new Error(`an assignment with key ${key} is already stored`);
  if (e.message.endsWith('assignments.assignment_id')) return new Error(`an assignment with id ${id} is already stored`);
  return err;
}
