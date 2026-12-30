import { defineQueries, sql } from '@pulpfixer/plugin-db/api';

/**
 * `pf {{name}}` lists the queries and the saga, `pf {{name}} <query> [--param value] [--json|--csv] [--db <connection>]`
 * runs one query and `pf {{name}} refresh [--note <text>]` runs the saga: three stages in order, asking once before
 * anything is written. Every query also runs alone (that is how a stage is repeated and tested).
 * Write the real queries and stages here (AGENTS.md has the rules) and replace the sample ones once they exist.
 */
export default defineQueries({
  name: '{{name}}',
  summary: '{{summary}}',
  connection: '{{connection}}',
  driver: '{{driver}}',
  queries: {
    ping: {
      summary: 'Check the connection: the database server time',
      run: (db) => db.all(sql`SELECT CURRENT_TIMESTAMP AS now`),
    },
    'ensure-log': {
      summary: 'Create the sample table refresh_log when it is not there',
      writes: true,
      run: (db) => db.exec(sql`CREATE TABLE IF NOT EXISTS refresh_log (ran_at TIMESTAMP, note VARCHAR(200))`),
    },
    record: {
      summary: 'Add one row to refresh_log',
      writes: true,
      params: { note: { default: 'refresh', help: 'the text to record' } },
      run: (db, { note }) => db.exec(sql`INSERT INTO refresh_log (ran_at, note) VALUES (CURRENT_TIMESTAMP, ${String(note)})`),
    },
    report: {
      summary: 'How many times the log was written, and the last time',
      // Under --dry-run the table may not exist yet (ensure-log only showed what it would do): say so instead of failing.
      run: (db, _params, q) => (q.dryRun ? [{ runs: null, last: null, note: 'dry run: nothing was written, so there is nothing to count' }] : db.all(sql`SELECT COUNT(*) AS runs, MAX(ran_at) AS last FROM refresh_log`)),
    },
  },
  sagas: {
    refresh: {
      summary: 'Prepare, load and report: three stages, one question before anything is written',
      params: { note: { default: 'refresh', help: 'the text the load stage records' } },
      stages: [
        { id: 'prepare', label: 'Prepare', steps: [{ query: 'ping' }, { query: 'ensure-log' }] },
        { id: 'load', label: 'Load', steps: [{ query: 'record' }] },
        { id: 'report', label: 'Report', steps: [{ query: 'report' }] },
      ],
    },
  },
});
