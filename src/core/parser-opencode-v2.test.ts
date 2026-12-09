/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/* Tests for the OpenCode V2 database reader: `session_v2` / `session_message` tables. */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it, expect, vi } from 'vitest';
import { EditLocIndex } from './edit-loc-diff';
import { findOpenCodeDirs, loadOpenCodeSession, parseOpenCodeSessions } from './parser-opencode';
import type { SessionSource } from './cache';

function withV2Database(run: (database: DatabaseSync, dbPath: string) => void): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-v2-test-'));
  const dbPath = path.join(root, 'opencode.db');
  const database = new DatabaseSync(dbPath);
  try {
    database.exec(`
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT, directory TEXT, path TEXT, title TEXT, slug TEXT,
        agent TEXT, model TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER,
        time_created INTEGER, time_updated INTEGER, data TEXT);
      CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
        type TEXT NOT NULL, call_id TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL,
        PRIMARY KEY (message_id, ordinal));
      INSERT INTO session_v2 VALUES ('ses_v2', 'project', '/repo/project', NULL, 'Project', 'project',
        'build', '{"id":"gpt-5","providerID":"openai"}', 1700000000000, 1700000010000);
    `);
    run(database, dbPath);
  } finally {
    database.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function insertV2Message(database: DatabaseSync, id: string, type: string, seq: number, data: object | string,
  sessionId = 'ses_v2', created = 1700000000000 + seq * 1000): void {
  database.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, sessionId, type, seq, created, created, typeof data === 'string' ? data : JSON.stringify(data));
}

function insertV2Part(database: DatabaseSync, messageId: string, sessionId: string, ordinal: number, type: string, data: object | string): void {
  const created = 1700000000000 + ordinal * 1000;
  database.prepare('INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, NULL, ?, ?, ?)')
    .run(messageId, sessionId, ordinal, type, created, created, typeof data === 'string' ? data : JSON.stringify(data));
}

describe('OpenCode V2 databases', () => {
  it('reads inline prompts, assistant content, models, tokens, tools, and source details', () => {
    withV2Database((database, dbPath) => {
      insertV2Message(database, 'user', 'user', 1, { text: 'Update the app', files: [] });
      insertV2Message(database, 'assistant', 'assistant', 2, {
        agent: 'plan', model: { id: 'gpt-5', providerID: 'openai', variant: 'high' },
        time: { created: 1700000002000, completed: 1700000004000 },
        tokens: { input: 100, output: 20, cache: { read: 30, write: 5 } }, finish: 'stop',
        content: [
          { type: 'reasoning', text: 'Private reasoning is not response text.' },
          { type: 'tool', name: 'read', state: { status: 'completed', input: { filePath: 'src/app.ts' } } },
          { type: 'tool', name: 'edit', state: { status: 'completed', input: { filePath: 'src/app.ts', oldString: 'old', newString: 'new\nline' } } },
          { type: 'tool', name: 'patch', state: { status: 'completed', input: { patchText: '*** Begin Patch\n*** Add File: src/new.ts\n+export {};\n*** End Patch' } } },
          { type: 'tool', name: 'subagent', state: { status: 'completed', input: { agent: 'explore' } } },
          { type: 'text', text: 'Updated the app.' },
        ],
      });
      const editLocIndex: EditLocIndex = new Map();
      const sources = new Map<string, SessionSource>();
      const originalDatabase = fs.readFileSync(dbPath);
      const sessions = parseOpenCodeSessions(dbPath, editLocIndex, sources);
      expect(sessions).toHaveLength(1);
      expect(sessions[0]).toMatchObject({ sessionId: 'ses_v2', harness: 'OpenCode', workspaceName: 'project', workspaceRootPath: '/repo/project' });
      expect(sessions[0].requests[0]).toMatchObject({
        requestId: 'user', messageText: 'Update the app',
        modelId: 'gpt-5', agentName: 'OpenCode', agentMode: 'plan', reasoningEffort: 'high', answerEvidence: 'final',
        promptTokens: 135, completionTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 5,
        totalElapsed: 3000, toolsUsed: ['read', 'edit', 'patch', 'subagent'],
        referencedFiles: ['src/app.ts'], editedFiles: ['src/app.ts', 'src/new.ts'], investigationDelegations: ['explore'],
      });
      expect(sessions[0].requests[0].responseText).toContain('Updated the app.');
      expect(sessions[0].requests[0].responseText).not.toContain('Private reasoning');
      expect(editLocIndex.get('user')?.get('src/app.ts')).toEqual({ added: 2, removed: 1 });
      expect(editLocIndex.get('user')?.get('src/new.ts')).toEqual({ added: 1, removed: 0 });
      expect(sources.get('ses_v2')).toMatchObject({ kind: 'opencode-db', filePath: dbPath });
      expect(loadOpenCodeSession(dbPath, 'ses_v2')).toEqual(sessions[0]);
      expect(fs.readFileSync(dbPath)).toEqual(originalDatabase);
    });
  });

  it('does not stamp OpenCode’s "default" variant as a medium reasoning effort', () => {
    withV2Database((database, dbPath) => {
      insertV2Message(database, 'user', 'user', 1, { text: 'Update the app' });
      insertV2Message(database, 'assistant', 'assistant', 2, {
        model: { id: 'gpt-5', providerID: 'openai', variant: 'default' },
        tokens: { input: 100, output: 20 }, finish: 'stop',
        content: [{ type: 'text', text: 'Updated the app.' }],
      });
      const session = parseOpenCodeSessions(dbPath)[0];
      // 'default' is OpenCode's uninformative label, not an effort selection: the effort stays unknown (null).
      expect(session.requests[0].reasoningEffort).toBeNull();
    });
  });

  it('uses sequence order, ignores control events, and captures the full agentic turn', () => {
    withV2Database((database, dbPath) => {
      insertV2Message(database, 'z-user', 'user', 1, { text: 'Explain it' }, 'ses_v2', 1700000001000);
      insertV2Message(database, 'b-step', 'assistant', 2, {
        model: { id: 'gpt-5', providerID: 'openai' }, tokens: { input: 10, output: 3 },
        content: [{ type: 'tool', name: 'read', state: { input: { filePath: 'app.ts' } } }], finish: 'tool-calls',
      }, 'ses_v2', 1700000001000);
      insertV2Message(database, 'system', 'system', 3, { text: 'Not a user prompt' });
      insertV2Message(database, 'compact', 'compaction', 4, { summary: 'Not an assistant response', tokens: { input: 900, output: 900 } });
      insertV2Message(database, 'a-final', 'assistant', 5, {
        model: { id: 'gpt-5', providerID: 'openai' }, tokens: { input: 100, output: 7, cache: { read: 50, write: 0 } },
        time: { created: 1700000005000, completed: 1700000006000 },
        content: [{ type: 'text', text: 'The answer.' }], finish: 'stop',
      });
      insertV2Message(database, 'next-user', 'user', 6, { text: 'Next question' });
      const session = parseOpenCodeSessions(dbPath)[0];
      expect(session.requests).toHaveLength(2);
      expect(session.requests[0]).toMatchObject({ messageText: 'Explain it', responseText: 'The answer.',
        promptTokens: 160, completionTokens: 10, cacheReadTokens: 50, totalElapsed: 5000, answerEvidence: 'final' });
      expect(session.requests[1]).toMatchObject({ messageText: 'Next question', promptTokens: null, completionTokens: null, answerEvidence: 'missing' });
      expect(session.lastMessageDate).toBe(1700000006000);
    });
  });

  it('ends a turn at its interrupted step, not at steps the server resumes after restarts', () => {
    withV2Database((database, dbPath) => {
      const t = (s: number) => 1700000000000 + s * 1000;
      // A turn whose step chain the user interrupted: the aborted step, then — days later, per server restart —
      // synthetic/system rows and a resume of the interrupted step with no user prompt behind it.
      insertV2Message(database, 'u1', 'user', 1, { text: 'Do the work' }, 'ses_v2', t(1));
      insertV2Message(database, 'step1', 'assistant', 2, {
        tokens: { input: 10, output: 3 }, finish: 'tool-calls',
        time: { created: t(2), completed: t(4) },
        content: [{ type: 'tool', name: 'read', state: { input: { filePath: 'app.ts' } } }],
      }, 'ses_v2', t(2));
      insertV2Message(database, 'interrupted', 'assistant', 3, {
        tokens: { input: 20, output: 5 }, finish: 'error',
        error: { type: 'aborted', message: 'Step interrupted' },
        time: { created: t(5), completed: t(7) },
      }, 'ses_v2', t(5));
      insertV2Message(database, 'restart', 'synthetic', 4, { text: 'The server restarted while you were working.' }, 'ses_v2', t(900));
      insertV2Message(database, 'date', 'system', 5, { text: "Today's date is now: …" }, 'ses_v2', t(900));
      insertV2Message(database, 'revival', 'assistant', 6, {
        tokens: { input: 90, output: 9 }, finish: 'stop',
        time: { created: t(901), completed: t(905) },
        content: [{ type: 'text', text: 'Revived without a prompt.' }],
      }, 'ses_v2', t(901));
      insertV2Message(database, 'u2', 'user', 7, { text: 'Follow-up question' }, 'ses_v2', t(910));
      insertV2Message(database, 'step2', 'assistant', 8, {
        tokens: { input: 30, output: 4 }, finish: 'stop',
        time: { created: t(911), completed: t(912) },
        content: [{ type: 'text', text: 'Follow-up answer.' }],
      }, 'ses_v2', t(911));
      const session = parseOpenCodeSessions(dbPath)[0];
      // The interrupted turn ends at its last step before the interruption: no revived step's time,
      // tokens or text may stretch or pollute it.
      expect(session.requests).toHaveLength(2);
      expect(session.requests[0]).toMatchObject({
        messageText: 'Do the work', totalElapsed: 6000,
        promptTokens: 30, completionTokens: 8,
      });
      expect(session.requests[0].responseText).toBe('');
      // A later prompt still gets its own answer, and the revival is not stolen by it either.
      expect(session.requests[1]).toMatchObject({
        messageText: 'Follow-up question', totalElapsed: 2000, promptTokens: 30,
        responseText: 'Follow-up answer.',
      });
      // Without the fix the revival stretched the session to its completed time.
      expect(session.lastMessageDate).toBe(t(912));
    });
  });

  it('keeps explicit zero tokens and skips malformed messages and unsuccessful edits', () => {
    withV2Database((database, dbPath) => {
      insertV2Message(database, 'bad-json', 'user', 1, '{');
      insertV2Message(database, 'bad-shape', 'assistant', 2, 'null');
      insertV2Message(database, 'user', 'user', 3, { text: 'Try editing' });
      insertV2Message(database, 'assistant', 'assistant', 4, { tokens: { input: 0, output: 0 }, content: [
        { type: 'tool', name: 'edit', state: { status: 'error', input: { filePath: 'failed.ts', oldString: 'old', newString: 'new' } } },
        { type: 'tool', name: 'patch', state: { status: 'running', input: { patchText: '*** Begin Patch\n*** Add File: running.ts\n+new\n*** End Patch' } } },
      ] });
      const editLocIndex: EditLocIndex = new Map();
      const sessions = parseOpenCodeSessions(dbPath, editLocIndex);
      expect(sessions).toHaveLength(1);
      expect(sessions[0].requests).toHaveLength(1);
      expect(sessions[0].requests[0]).toMatchObject({ promptTokens: 0, completionTokens: 0, editedFiles: [] });
      expect(editLocIndex.size).toBe(0);
    });
  });

  it('uses recorded tool diffs rather than estimating repeated replacements and patches', () => {
    withV2Database((database, dbPath) => {
      insertV2Message(database, 'user', 'user', 1, { text: 'Replace repeated text' });
      insertV2Message(database, 'assistant', 'assistant', 2, { content: [
        { type: 'tool', name: 'edit', state: {
          status: 'completed', input: { filePath: 'app.ts', oldString: 'old', newString: 'new', replaceAll: true },
          metadata: { filediff: { file: 'app.ts', additions: 3, deletions: 3 } },
        } },
        { type: 'tool', name: 'patch', state: {
          status: 'completed', input: { patchText: '*** Begin Patch\n*** Update File: app.ts\n-old\n+new\n*** End Patch' },
          metadata: { files: [{ file: 'app.ts', additions: 2, deletions: 2 }] },
        } },
        { type: 'tool', name: 'edit', state: {
          status: 'error', input: { filePath: 'failed.ts' }, metadata: { filediff: { file: 'failed.ts', additions: 9, deletions: 9 } },
        } },
      ] });
      const edits: EditLocIndex = new Map();
      expect(parseOpenCodeSessions(dbPath, edits)[0].requests[0].editedFiles).toEqual(['app.ts']);
      expect(edits.get('user')?.get('app.ts')).toEqual({ added: 5, removed: 5 });
    });
  });

  it('prefers V2 copies of migrated sessions while retaining V1-only sessions', () => {
    withV2Database((database, dbPath) => {
      database.exec(`
        CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT, directory TEXT, title TEXT, slug TEXT, time_created INTEGER, time_updated INTEGER);
        CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
        CREATE TABLE part (id TEXT PRIMARY KEY, session_id TEXT, message_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
        INSERT INTO session VALUES ('ses_v2', 'project', '/repo/project', 'Project', 'project', 1, 2);
        INSERT INTO session VALUES ('ses_v1', 'project', '/repo/legacy', 'Legacy', 'legacy', 1, 2);
        INSERT INTO message VALUES ('user', 'ses_v2', 1, 2, '{"role":"user","summary":{"title":"Old copy"}}');
        INSERT INTO message VALUES ('legacy-user', 'ses_v1', 1, 2, '{"role":"user","summary":{"title":"V1 only"}}');
      `);
      insertV2Message(database, 'user', 'user', 1, { text: 'Current copy' });
      const sessions = parseOpenCodeSessions(dbPath);
      expect(sessions).toHaveLength(2);
      expect(sessions.find(session => session.sessionId === 'ses_v2')?.requests[0].messageText).toBe('Current copy');
      expect(sessions.find(session => session.sessionId === 'ses_v1')?.requests[0].messageText).toBe('V1 only');
      expect(loadOpenCodeSession(dbPath, 'ses_v2')?.requests[0].messageText).toBe('Current copy');
      expect(loadOpenCodeSession(dbPath, 'ses_v1')?.requests[0].messageText).toBe('V1 only');
      // No V2 session parsed → the V1 read runs unjoined, so the V1 copy of ses_v2 is retained.
      database.exec("DELETE FROM session_message WHERE session_id = 'ses_v2'");
      expect(parseOpenCodeSessions(dbPath).map(session => session.sessionId)).toEqual(['ses_v2', 'ses_v1']);
      expect(loadOpenCodeSession(dbPath, 'ses_v2')?.requests[0].messageText).toBe('Old copy');
    });
  });

  it('discovers V2 channel databases in configured data roots', () => {
    withV2Database((database, dbPath) => {
      insertV2Message(database, 'user', 'user', 1, { text: 'Nightly session' });
      const root = path.dirname(dbPath);
      const base = path.join(root, 'opencode');
      fs.mkdirSync(base);
      const nightly = path.join(base, 'opencode-nightly.db');
      fs.copyFileSync(dbPath, nightly);
      vi.stubEnv('HOME', root);
      vi.stubEnv('USERPROFILE', root);
      vi.stubEnv('XDG_DATA_HOME', root);
      vi.stubEnv('LOCALAPPDATA', path.join(root, 'local-appdata'));
      try {
        expect(findOpenCodeDirs()).toEqual([nightly]);
        expect(parseOpenCodeSessions(nightly)[0].requests[0].messageText).toBe('Nightly session');
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });

  it('uses the V2 path when the session directory is empty', () => {
    withV2Database((database, dbPath) => {
      database.exec("UPDATE session_v2 SET directory = '', path = '/repo/alternate'");
      insertV2Message(database, 'user', 'user', 1, { text: 'Path session' });
      expect(parseOpenCodeSessions(dbPath)[0]).toMatchObject({ workspaceRootPath: '/repo/alternate', workspaceName: 'alternate' });
    });
  });

  it('reads sessions from a schema whose session_v2 has no path column', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-v2-schema-'));
    const dbPath = path.join(root, 'opencode.db');
    const database = new DatabaseSync(dbPath);
    try {
      // No `path` column: the directory expression must not fail the whole session SELECT.
      database.exec(`
        CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT, directory TEXT, title TEXT, slug TEXT,
          agent TEXT, model TEXT, time_created INTEGER, time_updated INTEGER);
        CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER,
          time_created INTEGER, time_updated INTEGER, data TEXT);
        INSERT INTO session_v2 VALUES ('ses_v2', 'project', '/repo/project', 'Project', 'project',
          'build', '{"id":"gpt-5","providerID":"openai"}', 1700000000000, 1700000010000);
      `);
      database.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run('user', 'ses_v2', 'user', 1, 1, 1, JSON.stringify({ text: 'Update the app' }));
      const sessions = parseOpenCodeSessions(dbPath);
      expect(sessions).toHaveLength(1);
      expect(sessions[0]).toMatchObject({ sessionId: 'ses_v2', workspaceRootPath: '/repo/project' });
      expect(sessions[0].requests[0].messageText).toBe('Update the app');
    } finally {
      database.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('serves the requested session from V2 when both versions store it', () => {
    withV2Database((database, dbPath) => {
      // The V1 row is excluded by the V2 anti-join, so the V2 copy is the only one parsed.
      database.exec(`
        CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT, directory TEXT, title TEXT, slug TEXT, time_created INTEGER, time_updated INTEGER);
        CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
        CREATE TABLE part (id TEXT PRIMARY KEY, session_id TEXT, message_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
        INSERT INTO session VALUES ('ses_v2', 'v1project', '/repo/v1', 'V1 Copy', 'v1', 1, 2);
        INSERT INTO message VALUES ('v1-user', 'ses_v2', 1, 2, '{"role":"user","summary":{"title":"V1 stale"}}');
      `);
      insertV2Message(database, 'user', 'user', 1, { text: 'V2 current' });
      const loaded = loadOpenCodeSession(dbPath, 'ses_v2');
      expect(loaded?.requests[0].messageText).toBe('V2 current');
    });
  });

  it('handles V2 messages with null content, null files, and non-user/assistant roles', () => {
    withV2Database((database, dbPath) => {
      // User with null files — should still produce a text part.
      insertV2Message(database, 'user', 'user', 1, { text: 'Hello', files: null as unknown as [] });
      // Assistant with null content — should produce no parts, no response text.
      insertV2Message(database, 'assistant', 'assistant', 2, { content: null as unknown as [] });
      // Non-user/assistant roles — should be ignored.
      insertV2Message(database, 'system', 'system', 3, { text: 'System message' });
      insertV2Message(database, 'tool', 'tool_result', 4, { text: 'Tool output' });
      const session = parseOpenCodeSessions(dbPath)[0];
      expect(session.requests).toHaveLength(1);
      expect(session.requests[0].messageText).toBe('Hello');
      expect(session.requests[0].responseText).toBe('');
    });
  });

  it('filters to a single session when loadOpenCodeSession is called with a sessionId', () => {
    withV2Database((database, dbPath) => {
      // Ensure ses_v2 has messages so it parses as a valid session.
      insertV2Message(database, 'user', 'user', 1, { text: 'Update the app' });
      insertV2Message(database, 'assistant', 'assistant', 2, {
        model: { id: 'gpt-5', providerID: 'openai' }, tokens: { input: 10, output: 5 },
        content: [{ type: 'text', text: 'Updated.' }], finish: 'stop',
      });
      // Insert a second session to verify filtering.
      database.exec(`
        INSERT INTO session_v2 VALUES ('ses_other', 'project', '/repo/other', NULL, 'Other', 'other',
          'build', '{"id":"gpt-5","providerID":"openai"}', 1700000020000, 1700000030000);
      `);
      insertV2Message(database, 'other-user', 'user', 1, { text: 'Other session prompt' }, 'ses_other');
      insertV2Message(database, 'other-assistant', 'assistant', 2, {
        model: { id: 'gpt-5', providerID: 'openai' }, tokens: { input: 10, output: 5 },
        content: [{ type: 'text', text: 'Other answer.' }], finish: 'stop',
      }, 'ses_other');
      const allSessions = parseOpenCodeSessions(dbPath);
      expect(allSessions).toHaveLength(2);
      // loadOpenCodeSession with a specific ID should return only that session.
      const filtered = loadOpenCodeSession(dbPath, 'ses_v2');
      expect(filtered).not.toBeNull();
      expect(filtered!.sessionId).toBe('ses_v2');
      expect(filtered!.requests[0].messageText).toBe('Update the app');
      const other = loadOpenCodeSession(dbPath, 'ses_other');
      expect(other).not.toBeNull();
      expect(other!.sessionId).toBe('ses_other');
      expect(other!.requests[0].messageText).toBe('Other session prompt');
    });
  });

  it('returns empty / null when the V2 database has zero sessions', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-empty-v2-'));
    const dbPath = path.join(root, 'opencode.db');
    const database = new DatabaseSync(dbPath);
    try {
      database.exec(`
        CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT, directory TEXT, path TEXT, title TEXT, slug TEXT,
          agent TEXT, model TEXT, time_created INTEGER, time_updated INTEGER);
        CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER,
          time_created INTEGER, time_updated INTEGER, data TEXT);
      `);
      expect(parseOpenCodeSessions(dbPath)).toEqual([]);
      expect(loadOpenCodeSession(dbPath, 'nonexistent')).toBeNull();
    } finally {
      database.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([true, false])('marks child sessions as subagent (session_v2 parent_id column: %s)', withParentColumn => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-v2-child-'));
    const dbPath = path.join(root, 'opencode.db');
    const database = new DatabaseSync(dbPath);
    try {
      database.exec(`
        CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT, ${withParentColumn ? 'parent_id TEXT, ' : ''}directory TEXT, path TEXT, title TEXT, slug TEXT,
          agent TEXT, model TEXT, time_created INTEGER, time_updated INTEGER);
        CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER,
          time_created INTEGER, time_updated INTEGER, data TEXT);
        INSERT INTO session_v2 VALUES ('ses_root', 'project', ${withParentColumn ? 'NULL, ' : ''}'/repo/project', NULL, 'Root', 'root',
          'build', '{"id":"gpt-5","providerID":"openai"}', 1, 2);
        INSERT INTO session_v2 VALUES ('ses_child', 'project', ${withParentColumn ? "'ses_root', " : ''}'/repo/project', NULL, 'Child', 'child',
          'build', '{"id":"gpt-5","providerID":"openai"}', 1, 2);
      `);
      const insert = database.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)');
      for (const id of ['ses_root', 'ses_child']) {
        insert.run(`${id}_user`, id, 'user', 1, 1, 1, JSON.stringify({ text: 'Prompt', files: [] }));
        insert.run(`${id}_assistant`, id, 'assistant', 2, 2, 2, JSON.stringify({ content: [{ type: 'text', text: 'Answer' }], finish: 'stop' }));
      }
      const sessions = parseOpenCodeSessions(dbPath);
      const kindsOf = (id: string) => (sessions.find(session => session.sessionId === id)?.requests ?? []).map(request => request.nonHumanKind);
      expect(kindsOf('ses_root')).toEqual([undefined]);
      expect(kindsOf('ses_child')).toEqual(withParentColumn ? ['subagent'] : [undefined]);
    } finally {
      database.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('uses the session title as display name unless it repeats the first prompt', () => {
    withV2Database((database, dbPath) => {
      // Fixture title 'Project' differs from the prompt → kept.
      insertV2Message(database, 'user', 'user', 1, { text: 'Update the app' });
      insertV2Message(database, 'assistant', 'assistant', 2, { content: [{ type: 'text', text: 'Done.' }] });
      // A title that is the first prompt itself (an auto title) → dropped.
      database.exec("INSERT INTO session_v2 VALUES ('ses_copy', 'project', '/repo/copy', NULL, 'Do the thing', 'copy', 'build', NULL, 1, 2)");
      insertV2Message(database, 'copy-user', 'user', 1, { text: 'Do the thing' }, 'ses_copy');
      insertV2Message(database, 'copy-assistant', 'assistant', 2, { content: [{ type: 'text', text: 'Done.' }] }, 'ses_copy');
      const sessions = parseOpenCodeSessions(dbPath);
      expect(sessions.find(session => session.sessionId === 'ses_v2')?.displayName).toBe('Project');
      expect(sessions.find(session => session.sessionId === 'ses_copy')?.displayName).toBeUndefined();
    });
  });

  it('reads assistant content stored only in session_part, the layout OpenCode 2 wrote from 2026-11-24 on', () => {
    withV2Database((database, dbPath) => {
      // User messages never have session_part rows, so their content stays inline.
      insertV2Message(database, 'user', 'user', 1, { text: 'Launch the sub-agent', files: [] });
      // An assistant message whose inline content is empty keeps its blocks in session_part.
      insertV2Message(database, 'assistant-parts', 'assistant', 2, { content: [] });
      insertV2Part(database, 'assistant-parts', 'ses_v2', 0, 'reasoning', { type: 'reasoning', text: 'Private reasoning is not response text.' });
      insertV2Part(database, 'assistant-parts', 'ses_v2', 1, 'tool', {
        type: 'tool', id: 'call_subagent', name: 'subagent', executed: false,
        state: { status: 'completed', input: { agent: 'explore' } },
      });
      insertV2Part(database, 'assistant-parts', 'ses_v2', 2, 'tool', {
        type: 'tool', id: 'call_read', name: 'read', executed: false,
        state: { status: 'completed', input: { filePath: 'src/app.ts' } },
      });
      insertV2Part(database, 'assistant-parts', 'ses_v2', 3, 'text', { type: 'text', text: 'Delegated the work and read the file.' });
      const session = parseOpenCodeSessions(dbPath)[0];
      expect(session.requests[0]).toMatchObject({
        messageText: 'Launch the sub-agent',
        toolsUsed: ['subagent', 'read'],
        referencedFiles: ['src/app.ts'],
      });
      expect(session.requests[0].responseText).toContain('Delegated the work and read the file.');
      expect(session.requests[0].responseText).not.toContain('Private reasoning');
    });
  });

  it('captures tools from inline and session_part content on a transition day without double-counting', () => {
    withV2Database((database, dbPath) => {
      // Pre-switchover turn: the assistant's content is the inline array.
      insertV2Message(database, 'user-inline', 'user', 1, { text: 'Edit the file' });
      insertV2Message(database, 'assistant-inline', 'assistant', 2, { content: [
        { type: 'tool', name: 'edit', state: { status: 'completed', input: { filePath: 'app.ts', oldString: 'old', newString: 'new' } } },
        { type: 'text', text: 'Edited inline.' },
      ] });
      // Post-switchover turn: empty inline content, its tool lives in session_part.
      insertV2Message(database, 'user-parts', 'user', 3, { text: 'Patch the file' });
      insertV2Message(database, 'assistant-parts', 'assistant', 4, { content: [] });
      insertV2Part(database, 'assistant-parts', 'ses_v2', 0, 'tool', {
        type: 'tool', id: 'call_patch', name: 'patch', executed: false,
        state: { status: 'completed', input: { patchText: '*** Begin Patch\n*** Add File: src/new.ts\n+export {};\n*** End Patch' } },
      });
      insertV2Part(database, 'assistant-parts', 'ses_v2', 1, 'text', { type: 'text', text: 'Patched from parts.' });
      const session = parseOpenCodeSessions(dbPath)[0];
      // Each turn keeps its own tools: neither layout's tool leaks onto the other turn.
      expect(session.requests).toHaveLength(2);
      expect(session.requests[0]).toMatchObject({ messageText: 'Edit the file', toolsUsed: ['edit'] });
      expect(session.requests[1]).toMatchObject({ messageText: 'Patch the file', toolsUsed: ['patch'] });
      expect(session.requests[0].responseText).toContain('Edited inline.');
      expect(session.requests[0].responseText).not.toContain('Patched from parts.');
      expect(session.requests[1].responseText).toContain('Patched from parts.');
      expect(session.requests[1].responseText).not.toContain('Edited inline.');
    });
  });
});
