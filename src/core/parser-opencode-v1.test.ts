/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/* Tests for the OpenCode V1 database reader: `session` / `message` / `part` tables. */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it, expect } from 'vitest';
import { EditLocIndex } from './edit-loc-diff';
import { parseOpenCodeSessions } from './parser-opencode';

function sqlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

describe('OpenCode V1-only database', () => {
  it('parses V1 tables when no V2 tables exist', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-v1-only-test-'));
    const dbPath = path.join(root, 'opencode.db');
    const userData = JSON.stringify({ role: 'user', summary: { title: 'V1 only session' } });
    const assistantData = JSON.stringify({ role: 'assistant', modelID: 'gpt-4', tokens: { input: 50, output: 10 } });
    try {
      const database = new DatabaseSync(dbPath);
      database.exec(`
        CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT, directory TEXT, title TEXT, slug TEXT, time_created INTEGER, time_updated INTEGER);
        CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
        CREATE TABLE part (id TEXT PRIMARY KEY, session_id TEXT, message_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
        INSERT INTO session VALUES ('v1only', 'proj', '/repo/v1', 'V1 Only', 'v1only', 1700000000000, 1700000002000);
        INSERT INTO message VALUES ('u1', 'v1only', 1700000000000, 1700000000000, ${sqlString(userData)});
        INSERT INTO message VALUES ('a1', 'v1only', 1700000001000, 1700000001000, ${sqlString(assistantData)});
      `);
      database.close();
      const sessions = parseOpenCodeSessions(dbPath);
      expect(sessions).toHaveLength(1);
      expect(sessions[0].sessionId).toBe('v1only');
      expect(sessions[0].requests[0].messageText).toBe('V1 only session');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('uses the session title as display name', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-v1-title-test-'));
    const dbPath = path.join(root, 'opencode.db');
    const userData = JSON.stringify({ role: 'user', summary: { title: 'Please fix the login bug in src/auth.ts' } });
    const assistantData = JSON.stringify({ role: 'assistant', modelID: 'gpt-4', tokens: { input: 50, output: 10 } });
    try {
      const database = new DatabaseSync(dbPath);
      database.exec(`
        CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT, directory TEXT, title TEXT, slug TEXT, time_created INTEGER, time_updated INTEGER);
        CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
        CREATE TABLE part (id TEXT PRIMARY KEY, session_id TEXT, message_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
        INSERT INTO session VALUES ('titled', 'proj', '/repo/v1', 'Fix the login bug', 'titled', 1700000000000, 1700000002000);
        INSERT INTO message VALUES ('u1', 'titled', 1700000000000, 1700000000000, ${sqlString(userData)});
        INSERT INTO message VALUES ('a1', 'titled', 1700000001000, 1700000001000, ${sqlString(assistantData)});
      `);
      database.close();
      const sessions = parseOpenCodeSessions(dbPath);
      expect(sessions).toHaveLength(1);
      expect(sessions[0].displayName).toBe('Fix the login bug');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('parses current opencode.db session, message, and diff data', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-db-test-'));
    const dbPath = path.join(root, 'opencode.db');
    const userData = JSON.stringify({
      role: 'user',
      summary: {
        title: 'update code',
        diffs: [{ file: 'src/app.ts', additions: 4, deletions: 2, status: 'modified' }],
      },
    });
    const assistantData = JSON.stringify({
      role: 'assistant',
      parentID: 'msg_user',
      modelID: 'claude-sonnet-4',
      tokens: { input: 100, output: 20 },
    });
    const sql = [
      'CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT, directory TEXT, title TEXT, slug TEXT, time_created INTEGER, time_updated INTEGER);',
      'CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);',
      'CREATE TABLE part (id TEXT PRIMARY KEY, session_id TEXT, message_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);',
      `INSERT INTO session VALUES ('ses_test', 'project', '/Users/me/proj', 'Project', 'project', 1700000000000, 1700000002000);`,
      `INSERT INTO message VALUES ('msg_user', 'ses_test', 1700000000000, 1700000000000, ${sqlString(userData)});`,
      `INSERT INTO message VALUES ('msg_assistant', 'ses_test', 1700000001000, 1700000002000, ${sqlString(assistantData)});`,
    ].join('\n');

    try {
      const database = new DatabaseSync(dbPath);
      database.exec(sql);
      database.close();
      const editLocIndex: EditLocIndex = new Map();
      const sessions = parseOpenCodeSessions(dbPath, editLocIndex);

      expect(sessions).toHaveLength(1);
      expect(sessions[0].requests[0].messageText).toBe('update code');
      expect(sessions[0].requests[0].editedFiles).toEqual(['src/app.ts']);
      expect(editLocIndex.get('msg_user')?.get('src/app.ts')).toEqual({ added: 4, removed: 2 });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
