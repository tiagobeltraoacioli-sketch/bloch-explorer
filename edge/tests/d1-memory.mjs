// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A D1 stand-in for tests: the same prepare/bind/all/batch surface the edge
// uses, executed by a real SQLite engine (node:sqlite) against the real
// schema file. The SQL in edge/telemetry.js is therefore run, not mocked.
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const schema = readFileSync(new URL('../../deploy/telemetry/schema.sql', import.meta.url), 'utf8');

export function memoryD1() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(schema);
  const execute = (sql, args) => {
    const statement = sqlite.prepare(sql);
    if (/^\s*select/i.test(sql)) {
      return { results: statement.all(...args).map(row => ({ ...row })), success: true, meta: { changes: 0 } };
    }
    const info = statement.run(...args);
    return { results: [], success: true, meta: { changes: Number(info.changes) } };
  };
  const statement = (sql, args = []) => ({
    sql, args,
    bind: (...next) => statement(sql, next),
    all: async () => execute(sql, args),
    run: async () => execute(sql, args),
  });
  return {
    sqlite,
    prepare: sql => statement(sql),
    async batch(statements) {
      sqlite.exec('BEGIN');
      try {
        const out = statements.map(item => execute(item.sql, item.args));
        sqlite.exec('COMMIT');
        return out;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  };
}
