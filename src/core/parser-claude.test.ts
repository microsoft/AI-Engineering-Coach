/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/* Tests for the Claude JSONL parser — focuses on synthetic user-record
 * filtering (tool_result deliveries, slash-command bookkeeping, interrupt
 * markers) so we don't inflate the missing-token rate. */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execSync } from 'child_process';
import { describe, it, expect, vi } from 'vitest';
import { EditLocIndex } from './edit-loc-diff';
import type { SessionSource } from './cache';
import { extractClaudeImageReferences, parseClaudeSessionFile, parseClaudeSessions } from './parser-claude';
import { withInheritedTurnsRemoved } from './fork-ownership';
import { Analyzer } from './analyzer';
import { getParseWarningCounts, getParseWarnings, MAX_FILE_SIZE, resetParseWarnings } from './parser-shared';
import { loadSourceSession } from './session-images';

vi.mock('fs', async importOriginal => ({ ...await importOriginal<typeof import('fs')>() }));

/** os.tmpdir() on Windows often returns 8.3 short names (e.g. TAMASB~1)
 *  that don't match readdirSync output. Resolve to the long form so
 *  tests that encode and decode filesystem paths work reliably. */
function longTmpDir(): string {
  const tmp = os.tmpdir();
  if (process.platform !== 'win32' || !tmp.includes('~')) return tmp;
  try {
    return execSync(
      `powershell -NoProfile -Command "(Get-Item ${JSON.stringify(tmp)}).FullName"`,
      { encoding: 'utf-8' },
    ).trim();
  } catch {
    return tmp;
  }
}

function makeUser(text: string, ts = '2025-06-15T10:00:00Z', extra: Record<string, unknown> = {}): object {
  return {
    type: 'user',
    timestamp: ts,
    sessionId: 'sess-1',
    cwd: '/Users/me/proj',
    message: { role: 'user', content: [{ type: 'text', text }] },
    ...extra,
  };
}

function makeToolResultUser(ts = '2025-06-15T10:00:01Z'): object {
  return {
    type: 'user',
    timestamp: ts,
    sessionId: 'sess-1',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'ok' }] },
  };
}

function makeAssistant(text: string, ts = '2025-06-15T10:00:02Z', usage?: Record<string, number>): object {
  return {
    type: 'assistant',
    timestamp: ts,
    sessionId: 'sess-1',
    message: {
      role: 'assistant',
      model: 'claude-sonnet-4',
      content: [{ type: 'text', text }],
      usage: usage ?? { input_tokens: 1000, output_tokens: 50 },
    },
  };
}

function makeToolAssistant(
  name: string,
  input: Record<string, unknown>,
  ts = '2025-06-15T10:00:02Z',
  id?: string,
): object {
  return {
    type: 'assistant',
    timestamp: ts,
    sessionId: 'sess-1',
    message: {
      role: 'assistant',
      model: 'claude-sonnet-4',
      content: [{ type: 'tool_use', id, name, input }],
      usage: { input_tokens: 100, output_tokens: 20 },
    },
  };
}

/** Writes one transcript line per entry: objects as JSON, strings as they are. Written line by line, so a test with
 *  very long lines does not also hold the whole file in memory. */
function withProjectsDir(filename: string, lines: Array<object | string>, run: (projectsDir: string) => void): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-parser-test-'));
  const projectsDir = path.join(root, 'projects');
  const projDir = path.join(projectsDir, '-Users-me-proj');
  fs.mkdirSync(projDir, { recursive: true });
  const fd = fs.openSync(path.join(projDir, filename), 'w');
  try {
    for (const [i, line] of lines.entries()) {
      if (i > 0) fs.writeSync(fd, '\n');
      fs.writeSync(fd, typeof line === 'string' ? line : JSON.stringify(line), null, 'utf-8');
    }
  } finally {
    fs.closeSync(fd);
  }
  try { run(projectsDir); } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

describe('parseClaudeSessions', () => {
  it('reads a transcript whose path is longer than Windows’ classic 260-character limit', () => {
    // Claude Code names a project folder after its whole working directory, so deep repositories give long paths.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-long-path-'));
    try {
      // Long whatever the temp folder: a deep home, and a project folder named after a deep working directory.
      const projects = path.join(root, 'home-folder-'.repeat(8), 'projects');
      const projDir = path.join(projects, '-C-' + 'very-deep-working-directory-'.repeat(7) + 'repo');
      fs.mkdirSync(projDir, { recursive: true });
      const file = path.join(projDir, '0f0e0d0c-0000-4000-8000-000000000288.jsonl');
      fs.writeFileSync(file, [makeUser('prompt', '2025-06-15T10:00:00Z'), makeAssistant('answer', '2025-06-15T10:00:05Z')].map(l => JSON.stringify(l)).join('\n'));
      expect(file.length).toBeGreaterThan(350);
      expect(parseClaudeSessions(projects).flatMap(w => w.sessions).map(s => s.requests.length)).toEqual([1]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('marks how much older than the transcript’s first line a prompt is: a fork’s copied history', () => {
    withProjectsDir('fork.jsonl', [
      { type: 'queue-operation', timestamp: '2025-06-15T10:10:00Z', sessionId: 'fork-1' },
      makeUser('copied prompt', '2025-06-15T10:00:00Z', { uuid: 'u1', sessionId: 'fork-1' }),
      makeAssistant('copied answer', '2025-06-15T10:00:05Z'),
      makeUser('new prompt', '2025-06-15T10:10:01Z', { uuid: 'u2', sessionId: 'fork-1' }),
      makeAssistant('new answer', '2025-06-15T10:10:05Z'),
    ], (projectsDir) => {
      const file = path.join(projectsDir, '-Users-me-proj', 'fork.jsonl');
      expect(parseClaudeSessionFile(file, 'ws', 'proj')?.requests.map(r => r.historyLeadMs)).toEqual([600_000, undefined]);
      // Ten minutes older than the transcript: a copy even with its source not loaded, so the parse leaves it out.
      expect(parseClaudeSessions(projectsDir)[0].sessions[0]).toMatchObject({ requestCount: 1, inheritedTurns: 1 });
    });
    withProjectsDir('plain.jsonl', [
      { type: 'queue-operation', timestamp: '2025-06-15T10:00:00Z', sessionId: 'plain-1' },
      makeUser('prompt', '2025-06-15T10:00:00Z', { uuid: 'u1', sessionId: 'plain-1' }),
      makeAssistant('answer', '2025-06-15T10:00:05Z'),
    ], (projectsDir) => {
      expect(parseClaudeSessions(projectsDir)[0].sessions[0].requests.map(r => r.historyLeadMs)).toEqual([undefined]);
    });
  });

  it('records every AskUserQuestion as a stop, answered only with a non-empty, successful result', () => {
    const answer = (id: string, ts: string, isError = false, content = isError ? 'no user' : 'User answered: B') => ({
      type: 'user', timestamp: ts, sessionId: 'sess-1',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, ...(isError ? { is_error: true } : {}) }] },
    });
    withProjectsDir('s.jsonl', [
      makeUser('plan it', '2025-06-15T10:00:00Z'),
      makeToolAssistant('AskUserQuestion', { questions: [] }, '2025-06-15T10:00:05Z', 'q1'),
      answer('q1', '2025-06-15T10:04:05Z'),
      makeToolAssistant('AskUserQuestion', { questions: [] }, '2025-06-15T10:04:10Z', 'q2'),
      answer('q2', '2025-06-15T10:04:11Z', true),
      makeToolAssistant('AskUserQuestion', { questions: [] }, '2025-06-15T10:04:20Z', 'q3'),
      answer('q3', '2025-06-15T10:04:20Z', false, ''),
      makeAssistant('done', '2025-06-15T10:05:00Z'),
    ], (projectsDir) => {
      const request = parseClaudeSessions(projectsDir)[0].sessions[0].requests[0];
      const ms = Date.parse;
      expect(request.userWaits).toEqual([
        { start: ms('2025-06-15T10:00:05Z'), end: ms('2025-06-15T10:04:05Z'), kind: 'question', answered: true, text: { answer: 'User answered: B' } },
        { start: ms('2025-06-15T10:04:10Z'), end: ms('2025-06-15T10:04:11Z'), kind: 'question', answered: false },
        { start: ms('2025-06-15T10:04:20Z'), end: ms('2025-06-15T10:04:20Z'), kind: 'question', answered: false },
      ]);
      expect(request.totalElapsed).toBe(300_000);
    });
  });

  it('keeps the agent’s own text apart from the file contents its write tools wrote', () => {
    withProjectsDir('s.jsonl', [
      makeUser('write it'),
      makeAssistant('I will write the file.', '2025-06-15T10:00:01Z'),
      makeToolAssistant('Write', { file_path: '/p/a.ts', content: 'export const x = 1;' }, '2025-06-15T10:00:02Z', 't1'),
      { type: 'user', timestamp: '2025-06-15T10:00:03Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } },
    ], (projectsDir) => {
      const request = parseClaudeSessions(projectsDir)[0].sessions[0].requests[0];
      expect(request.responseText).toContain('export const x = 1;');
      expect(request.replyText).toBe('I will write the file.');
    });
  });

  it('logs an empty reply, not the file contents, for a turn that only wrote a file', () => {
    withProjectsDir('s.jsonl', [
      makeUser('write it'),
      makeToolAssistant('Write', { file_path: '/p/a.ts', content: 'export const x = 1;' }, '2025-06-15T10:00:02Z', 't1'),
      { type: 'user', timestamp: '2025-06-15T10:00:03Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } },
    ], (projectsDir) => {
      const request = parseClaudeSessions(projectsDir)[0].sessions[0].requests[0];
      expect([request.responseText.includes('export const x = 1;'), request.replyText]).toEqual([true, '']);
    });
  });

  it('marks a turn logged with its own queue or API records as logged live, and a fork’s copied turn not', () => {
    withProjectsDir('s.jsonl', [
      { type: 'queue-operation', timestamp: '2025-06-15T10:00:00Z', sessionId: 'sess-1', operation: 'enqueue' },
      makeUser('first', '2025-06-15T10:00:00Z', { uuid: 'u1' }),
      { type: 'api-request', timestamp: '2025-06-15T10:00:01Z', sessionId: 'sess-1' },
      makeAssistant('one', '2025-06-15T10:00:02Z'),
      // Copied from another transcript: conversation lines only.
      makeUser('second', '2025-06-15T10:01:00Z', { uuid: 'u2' }),
      makeAssistant('two', '2025-06-15T10:01:02Z'),
      // Only its API request record says this turn was logged live; the record itself is left out of the parse.
      makeUser('third', '2025-06-15T10:02:00Z', { uuid: 'u3' }),
      { type: 'api-request', timestamp: '2025-06-15T10:02:01Z', sessionId: 'sess-1', body: 'x'.repeat(4096) },
      makeAssistant('three', '2025-06-15T10:02:02Z'),
    ], (projectsDir) => {
      expect(parseClaudeSessions(projectsDir)[0].sessions[0].requests.map(r => r.loggedLive)).toEqual([true, undefined, true]);
    });
  });

  it('keeps a fork’s queue record with its own new prompt, so the copied turn before it stays a copy', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-fork-boundary-'));
    try {
      const projDir = path.join(root, 'projects', '-Users-me-proj');
      fs.mkdirSync(projDir, { recursive: true });
      const line = (o: object, sessionId: string) => JSON.stringify({ ...o, sessionId });
      const queue = (ts: string) => ({ type: 'queue-operation', timestamp: ts, operation: 'enqueue' });
      const shared = [makeUser('first', '2025-06-15T10:00:00Z', { uuid: 'u1' }), makeAssistant('one', '2025-06-15T10:00:05Z')];
      // The fork lost its opening records: its copies, then its own queued prompt. Its file is written first, so it
      // starts no later than its source by every measure but who logged the shared turn live.
      fs.writeFileSync(path.join(projDir, 'fork.jsonl'), [...shared, queue('2025-06-15T10:20:00Z'), makeUser('mine', '2025-06-15T10:20:00Z', { uuid: 'u2' }),
        { type: 'api-request', timestamp: '2025-06-15T10:20:01Z' }, makeAssistant('two', '2025-06-15T10:20:05Z')].map(o => line(o, 'fork')).join('\n'));
      // The source logged its turns live, and went on later.
      fs.writeFileSync(path.join(projDir, 'src.jsonl'), [queue('2025-06-15T10:00:00Z'), shared[0], { type: 'api-request', timestamp: '2025-06-15T10:00:01Z' }, shared[1],
        queue('2025-06-15T10:30:00Z'), makeUser('later', '2025-06-15T10:30:00Z', { uuid: 'u3' }), { type: 'api-request', timestamp: '2025-06-15T10:30:01Z' }, makeAssistant('three', '2025-06-15T10:30:05Z')]
        .map(o => line(o, 'src')).join('\n'));
      const sessions = parseClaudeSessions(path.join(root, 'projects')).flatMap(w => w.sessions);
      // The parse already counts the copied turn once, in the source, and links the fork to it.
      expect(sessions.find(s => s.sessionId === 'src')?.requests.map(r => r.messageText)).toEqual(['first', 'later']);
      expect(sessions.find(s => s.sessionId === 'fork')).toMatchObject({ forkedFromId: 'src', inheritedTurns: 1 });
      expect(sessions.find(s => s.sessionId === 'fork')?.requests.map(r => r.loggedLive)).toEqual([true]);
      const fork = withInheritedTurnsRemoved(sessions).find(s => s.sessionId === 'fork');
      expect([fork?.requests.map(r => r.messageText), fork?.forkedFromId, fork?.inheritedTurns]).toEqual([['mine'], 'src', 1]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps an AskUserQuestion call’s questions, options, your answer and what the agent said before it', () => {
    withProjectsDir('s.jsonl', [
      makeUser('plan it', '2025-06-15T10:00:00Z'),
      makeAssistant('Two ways to do this.', '2025-06-15T10:00:03Z'),
      makeToolAssistant('AskUserQuestion', {
        questions: [{ question: 'Which approach?', header: 'Approach', options: [{ label: 'Rewrite', description: 'x' }, { label: 'Patch' }], multiSelect: false }],
      }, '2025-06-15T10:00:05Z', 'q1'),
      { type: 'user', timestamp: '2025-06-15T10:01:00Z', sessionId: 'sess-1', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'q1', content: [{ type: 'text', text: 'User has answered your questions: "Which approach?"="Patch"' }] }] } },
      makeAssistant('done', '2025-06-15T10:02:00Z'),
    ], (projectsDir) => {
      const [wait] = parseClaudeSessions(projectsDir)[0].sessions[0].requests[0].userWaits ?? [];
      expect(wait.text).toEqual({
        ask: 'Which approach?', choices: ['Rewrite', 'Patch'], before: 'Two ways to do this.', answer: 'User has answered your questions: "Which approach?"="Patch"',
      });
    });
  });

  it('keeps a fork that holds only copied turns, from its transcript to the Sessions list', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-fork-copies-only-'));
    try {
      const projDir = path.join(root, 'projects', '-Users-me-proj');
      fs.mkdirSync(projDir, { recursive: true });
      const line = (o: object, sessionId: string) => JSON.stringify({ ...o, sessionId });
      const shared = [makeUser('first', '2025-06-15T10:00:00Z', { uuid: 'u1' }), makeAssistant('one', '2025-06-15T10:00:05Z')];
      fs.writeFileSync(path.join(projDir, 'src.jsonl'), [{ type: 'queue-operation', timestamp: '2025-06-15T10:00:00Z', operation: 'enqueue' }, shared[0],
        { type: 'api-request', timestamp: '2025-06-15T10:00:01Z' }, shared[1]].map(o => line(o, 'src')).join('\n'));
      fs.writeFileSync(path.join(projDir, 'fork.jsonl'), shared.map(o => line(o, 'fork')).join('\n'));
      const sessions = parseClaudeSessions(path.join(root, 'projects')).flatMap(w => w.sessions);
      expect(sessions.find(s => s.sessionId === 'fork')).toMatchObject({ requestCount: 0, inheritedTurns: 1, forkedFromId: 'src' });
      const listed = new Analyzer(sessions, new Map()).getSessions(1, 50).sessions.map(s => [s.sessionId, s.requestCount]);
      expect(listed.sort()).toEqual([['fork', 0], ['src', 1]]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('links no source when two transcripts logged the copied history live, and still counts each turn once', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-fork-two-sources-'));
    try {
      const projDir = path.join(root, 'projects', '-Users-me-proj');
      fs.mkdirSync(projDir, { recursive: true });
      const line = (o: object, sessionId: string) => JSON.stringify({ ...o, sessionId });
      const queue = (ts: string) => ({ type: 'queue-operation', timestamp: ts, operation: 'enqueue' });
      const liveTurn = (text: string, ts: string, uuid: string) => [queue(ts), makeUser(text, ts, { uuid }), { type: 'api-request', timestamp: ts }, makeAssistant('ok', ts)];
      const sharedLive = [...liveTurn('first', '2025-06-15T10:00:00Z', 'u1'), ...liveTurn('second', '2025-06-15T10:05:00Z', 'u2')];
      fs.writeFileSync(path.join(projDir, 'a.jsonl'), [...sharedLive, ...liveTurn('in a', '2025-06-15T10:30:00Z', 'ua')].map(o => line(o, 'a')).join('\n'));
      fs.writeFileSync(path.join(projDir, 'b.jsonl'), [...sharedLive, ...liveTurn('in b', '2025-06-15T10:31:00Z', 'ub')].map(o => line(o, 'b')).join('\n'));
      fs.writeFileSync(path.join(projDir, 'fork.jsonl'), [makeUser('first', '2025-06-15T10:00:00Z', { uuid: 'u1' }), makeAssistant('ok', '2025-06-15T10:00:00Z'),
        makeUser('second', '2025-06-15T10:05:00Z', { uuid: 'u2' }), makeAssistant('ok', '2025-06-15T10:05:00Z'),
        ...liveTurn('mine', '2025-06-15T10:20:00Z', 'u4')].map(o => line(o, 'fork')).join('\n'));
      const sessions = parseClaudeSessions(path.join(root, 'projects')).flatMap(w => w.sessions);
      const fork = sessions.find(s => s.sessionId === 'fork');
      expect([fork?.requests.map(r => r.messageText), fork?.inheritedTurns, fork?.forkedFromId, fork?.forkSourceAmbiguous]).toEqual([['mine'], 2, undefined, true]);
      const ids = sessions.flatMap(s => s.requests.map(r => r.userEventId)).sort();
      expect(ids).toEqual(['u1', 'u2', 'u4', 'ua', 'ub']);
      expect(sessions.filter(s => s.forkedFromId)).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps an unanswered AskUserQuestion until the next line, and pairs an answer that comes after your next prompt', () => {
    const ms = Date.parse;
    withProjectsDir('s.jsonl', [
      makeUser('plan it', '2025-06-15T10:00:00Z'),
      makeToolAssistant('AskUserQuestion', { questions: [] }, '2025-06-15T10:00:05Z', 'q1'),
      // You typed instead of answering: the question stopped the agent until then, and got no answer.
      makeUser('never mind, do X', '2025-06-15T10:03:00Z'),
      makeToolAssistant('AskUserQuestion', { questions: [] }, '2025-06-15T10:03:05Z', 'q2'),
      makeUser('also Y', '2025-06-15T10:04:00Z'),
      // q2's answer is logged after that prompt.
      { type: 'user', timestamp: '2025-06-15T10:06:00Z', sessionId: 'sess-1', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'q2', content: 'User answered: B' }] } },
      makeAssistant('done', '2025-06-15T10:07:00Z'),
    ], (projectsDir) => {
      const waits = parseClaudeSessions(projectsDir)[0].sessions[0].requests.map(r => r.userWaits);
      expect(waits).toEqual([
        [{ start: ms('2025-06-15T10:00:05Z'), end: ms('2025-06-15T10:03:00Z'), kind: 'question', answered: false }],
        [{ start: ms('2025-06-15T10:03:05Z'), end: ms('2025-06-15T10:06:00Z'), kind: 'question', answered: true, text: { answer: 'User answered: B' } }],
        undefined,
      ]);
    });
  });

  it('extracts current Edit new_string and MultiEdit deltas', () => {
    withProjectsDir('s.jsonl', [
      makeUser('edit files', '2025-06-15T10:00:00Z', { uuid: 'request_claude_edit' }),
      makeToolAssistant('Edit', {
        file_path: '/Users/me/proj/app.ts',
        old_string: 'a\nold',
        new_string: 'a\nnew\nextra',
      }),
      makeToolAssistant('MultiEdit', {
        file_path: '/Users/me/proj/other.ts',
        edits: [
          { old_string: 'old1', new_string: 'new1' },
          { old_string: 'old2', new_string: 'new2\nextra2' },
        ],
      }, '2025-06-15T10:00:03Z'),
    ], (projectsDir) => {
      const editLocIndex: EditLocIndex = new Map();
      const request = parseClaudeSessions(projectsDir, editLocIndex)[0].sessions[0].requests[0];

      expect(request.toolsUsed).toEqual(['Edit', 'MultiEdit']);
      expect(request.editedFiles).toEqual([
        '/Users/me/proj/app.ts',
        '/Users/me/proj/other.ts',
      ]);
      expect(editLocIndex.get('request_claude_edit')?.get('/Users/me/proj/app.ts'))
        .toEqual({ added: 2, removed: 1 });
      expect(editLocIndex.get('request_claude_edit')?.get('/Users/me/proj/other.ts'))
        .toEqual({ added: 3, removed: 2 });
    });
  });

  it('excludes edits whose correlated tool result reports an error', () => {
    withProjectsDir('s.jsonl', [
      makeUser('edit a file', '2025-06-15T10:00:00Z', { uuid: 'request_failed_edit' }),
      makeToolAssistant('Edit', {
        file_path: '/Users/me/proj/app.ts',
        old_string: 'old',
        new_string: 'new',
      }, '2025-06-15T10:00:01Z', 'tool-failed'),
      {
        type: 'user',
        timestamp: '2025-06-15T10:00:02Z',
        sessionId: 'sess-1',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tool-failed', is_error: true }],
        },
      },
    ], (projectsDir) => {
      const editLocIndex: EditLocIndex = new Map();
      const request = parseClaudeSessions(projectsDir, editLocIndex)[0].sessions[0].requests[0];

      expect(request.toolsUsed).toEqual(['Edit']);
      expect(request.editedFiles).toEqual([]);
      expect(editLocIndex.has('request_failed_edit')).toBe(false);
    });
  });

  it('excludes correlated edits without a tool result', () => {
    withProjectsDir('s.jsonl', [
      makeUser('edit a file', '2025-06-15T10:00:00Z', { uuid: 'request_incomplete_edit' }),
      makeToolAssistant('Edit', {
        file_path: '/Users/me/proj/app.ts',
        old_string: 'old',
        new_string: 'new',
      }, '2025-06-15T10:00:01Z', 'tool-incomplete'),
    ], (projectsDir) => {
      const editLocIndex: EditLocIndex = new Map();
      const request = parseClaudeSessions(projectsDir, editLocIndex)[0].sessions[0].requests[0];

      expect(request.editedFiles).toEqual([]);
      expect(editLocIndex.size).toBe(0);
    });
  });

  it('captures explicit WebFetch hosts and resets them for each human turn', () => {
    withProjectsDir('sources.jsonl', [
      makeUser('Why?'),
      { type: 'assistant', message: { content: [
        { type: 'tool_use', name: 'WebFetch', input: { url: 'https://docs.python.org/3/?private=1' } },
        { type: 'tool_use', name: 'WebSearch', input: { query: 'https://not-a-source.example' } },
      ] } },
      makeAssistant('An answer.'),
      makeUser('How?', '2025-06-15T10:01:00Z'),
      makeAssistant('Another answer.', '2025-06-15T10:01:01Z'),
    ], projectsDir => {
      expect(parseClaudeSessions(projectsDir)[0].sessions[0].requests.map(request => request.webDomains))
        .toEqual([['docs.python.org'], []]);
    });
  });

  it('keeps human IDs and final-answer evidence, without counting tool commentary as an answer', () => {
    withProjectsDir('s.jsonl', [
      makeUser('Why?', undefined, { uuid: 'human-1' }),
      { type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'An answer.' }] } },
      makeUser('How?', '2025-06-15T10:01:00Z', { uuid: 'human-2' }),
      makeAssistant('I will inspect it.'),
      { type: 'assistant', message: { stop_reason: 'tool_use', content: [
        { type: 'tool_use', name: 'Read', input: { file_path: '/repo/a.ts' } },
        { type: 'tool_use', name: 'Agent', input: { subagent_type: 'Explore' } },
      ] } },
    ], projectsDir => {
      expect(parseClaudeSessions(projectsDir)[0].sessions[0].requests).toMatchObject([
        { userEventId: 'human-1', answerEvidence: 'final' },
        { userEventId: 'human-2', answerEvidence: 'missing', toolsUsed: ['Read', 'Agent'], referencedFiles: ['/repo/a.ts'],
          investigationDelegations: ['explore'] },
      ]);
    });
  });

  it.each([{ isSidechain: true }, { isMeta: true }, { isCompactSummary: true }])('excludes %j messages from Curiosity without dropping their session data', extra => {
    withProjectsDir('s.jsonl', [
      makeUser('Why does this fail?', undefined, extra),
      makeAssistant('Because the input is missing.'),
    ], projectsDir => {
      const sessions = parseClaudeSessions(projectsDir).flatMap(workspace => workspace.sessions);
      expect(sessions).toHaveLength(1);
      expect(sessions[0].requests).toHaveLength(1);
      expect(sessions[0].requests[0].curiosity).toEqual({ kind: 'excluded', excerpts: [] });
    });
  });

  it('skips tool_result-only user records and merges following assistant into prior real user request', () => {
    withProjectsDir('s.jsonl', [
      makeUser('write a file please'),
      makeAssistant('I will use the Write tool', '2025-06-15T10:00:01Z',
        { input_tokens: 100, output_tokens: 30 }),
      makeToolResultUser('2025-06-15T10:00:02Z'),
      makeAssistant('Done.', '2025-06-15T10:00:03Z',
        { input_tokens: 200, output_tokens: 10 }),
    ], (projectsDir) => {
      const result = parseClaudeSessions(projectsDir);
      expect(result).toHaveLength(1);
      const session = result[0].sessions[0];
      // ONE request, not two — the tool_result delivery is consumed into
      // the parent request alongside both assistant follow-ups
      expect(session.requests).toHaveLength(1);
      expect(session.requests[0].promptTokens).toBe(300);  // sum of both assistants
      expect(session.requests[0].completionTokens).toBe(40);
    });
  });

  it('skips slash-command bookkeeping records (<command-name>, <local-command-stdout>)', () => {
    withProjectsDir('s.jsonl', [
      // Three slash-command records that have text but aren't real prompts —
      // these used to be parsed as missing-token requests.
      makeUser('<local-command-caveat>resumed conversation</local-command-caveat>'),
      makeUser('<command-name>/mcp</command-name>'),
      makeUser('<local-command-stdout>No MCP servers configured.</local-command-stdout>'),
      // Real user prompt comes after
      makeUser('how does mcp work?', '2025-06-15T10:01:00Z'),
      makeAssistant('It works like this…', '2025-06-15T10:01:01Z',
        { input_tokens: 500, output_tokens: 100 }),
    ], (projectsDir) => {
      const session = parseClaudeSessions(projectsDir)[0].sessions[0];
      expect(session.requests).toHaveLength(1);
      expect(session.requests[0].messageText).toContain('how does mcp work?');
    });
  });

  it('skips [Request interrupted by user…] markers', () => {
    withProjectsDir('s.jsonl', [
      makeUser('do something'),
      makeAssistant('starting', '2025-06-15T10:00:01Z',
        { input_tokens: 100, output_tokens: 5 }),
      makeUser('[Request interrupted by user for tool use]', '2025-06-15T10:00:02Z'),
      // Real follow-up
      makeUser('actually do this instead', '2025-06-15T10:00:03Z'),
      makeAssistant('ok', '2025-06-15T10:00:04Z',
        { input_tokens: 200, output_tokens: 5 }),
    ], (projectsDir) => {
      const session = parseClaudeSessions(projectsDir)[0].sessions[0];
      expect(session.requests).toHaveLength(2);
      expect(session.requests[0].messageText).toBe('do something');
      expect(session.requests[1].messageText).toBe('actually do this instead');
    });
  });

  it('marks tokens as missing when a real user prompt has no assistant response', () => {
    withProjectsDir('s.jsonl', [
      makeUser('this prompt errors and gets no response'),
      // No assistant follow-up
    ], (projectsDir) => {
      const session = parseClaudeSessions(projectsDir)[0].sessions[0];
      expect(session.requests).toHaveLength(1);
      expect(session.requests[0].promptTokens).toBeNull();
      expect(session.requests[0].completionTokens).toBeNull();
    });
  });

  // ---- entrypoint classification & subagent merging ----

  it('classifies cli entrypoint as interactive Claude harness', () => {
    withProjectsDir('s.jsonl', [
      makeUser('hi', '2025-06-15T10:00:00Z', { entrypoint: 'cli' }),
      makeAssistant('hello', '2025-06-15T10:00:01Z', { input_tokens: 10, output_tokens: 5 }),
    ], (projectsDir) => {
      const session = parseClaudeSessions(projectsDir)[0].sessions[0];
      expect(session.harness).toBe('Claude');
      expect(session.launcherKind).toBe('interactive');
      expect(session.entrypoint).toBe('cli');
    });
  });

  it('classifies claude-desktop entrypoint as interactive Claude harness', () => {
    withProjectsDir('s.jsonl', [
      makeUser('hi', '2025-06-15T10:00:00Z', { entrypoint: 'claude-desktop' }),
      makeAssistant('hello', '2025-06-15T10:00:01Z', { input_tokens: 10, output_tokens: 5 }),
    ], (projectsDir) => {
      const session = parseClaudeSessions(projectsDir)[0].sessions[0];
      expect(session.harness).toBe('Claude');
      expect(session.launcherKind).toBe('interactive');
    });
  });

  it('classifies sdk-ts entrypoint as programmatic Claude harness', () => {
    withProjectsDir('s.jsonl', [
      makeUser('hi', '2025-06-15T10:00:00Z', { entrypoint: 'sdk-ts' }),
      makeAssistant('hello', '2025-06-15T10:00:01Z', { input_tokens: 10, output_tokens: 5 }),
    ], (projectsDir) => {
      const session = parseClaudeSessions(projectsDir)[0].sessions[0];
      expect(session.harness).toBe('Claude');
      expect(session.launcherKind).toBe('programmatic');
      expect(session.entrypoint).toBe('sdk-ts');
    });
  });

  it('defaults missing entrypoint to programmatic Claude harness', () => {
    withProjectsDir('s.jsonl', [
      makeUser('hi'),  // no entrypoint field at all
      makeAssistant('hello', '2025-06-15T10:00:01Z', { input_tokens: 10, output_tokens: 5 }),
    ], (projectsDir) => {
      const session = parseClaudeSessions(projectsDir)[0].sessions[0];
      expect(session.harness).toBe('Claude');
      expect(session.launcherKind).toBe('programmatic');
      expect(session.entrypoint).toBeUndefined();
    });
  });

  it('defaults unknown entrypoint to programmatic (allow-list discipline)', () => {
    withProjectsDir('s.jsonl', [
      makeUser('hi', '2025-06-15T10:00:00Z', { entrypoint: 'some-future-launcher' }),
      makeAssistant('hello', '2025-06-15T10:00:01Z', { input_tokens: 10, output_tokens: 5 }),
    ], (projectsDir) => {
      const session = parseClaudeSessions(projectsDir)[0].sessions[0];
      expect(session.harness).toBe('Claude');
      expect(session.launcherKind).toBe('programmatic');
      expect(session.entrypoint).toBe('some-future-launcher');
    });
  });

  it('merges subagent files into the parent session, sorted by timestamp', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-subagent-test-'));
    const projectsDir = path.join(root, 'projects');
    const projDir = path.join(projectsDir, '-Users-me-proj');
    const subDir = path.join(projDir, 'parent-sess', 'subagents');
    fs.mkdirSync(subDir, { recursive: true });

    // Parent session at top-level
    fs.writeFileSync(
      path.join(projDir, 'parent-sess.jsonl'),
      [
        makeUser('parent prompt', '2025-06-15T10:00:00Z',
          { sessionId: 'parent-sess', entrypoint: 'sdk-ts' }),
        makeAssistant('parent reply', '2025-06-15T10:00:01Z',
          { input_tokens: 100, output_tokens: 20 }),
      ].map(l => JSON.stringify(l)).join('\n'),
      'utf-8',
    );

    // Subagent file (later timestamp) should be merged in but appear after parent request
    fs.writeFileSync(
      path.join(subDir, 'agent-1.jsonl'),
      [
        makeUser('subagent task', '2025-06-15T10:00:30Z',
          { sessionId: 'agent-1', entrypoint: 'sdk-ts' }),
        makeAssistant('subagent reply', '2025-06-15T10:00:31Z',
          { input_tokens: 50, output_tokens: 10 }),
      ].map(l => JSON.stringify(l)).join('\n'),
      'utf-8',
    );

    try {
      const result = parseClaudeSessions(projectsDir);
      expect(result).toHaveLength(1);
      const sessions = result[0].sessions;
      // Only ONE session — subagent merged into parent, not standalone
      expect(sessions).toHaveLength(1);
      expect(sessions[0].sessionId).toBe('parent-sess');
      expect(sessions[0].requests).toHaveLength(2);
      // Sorted by timestamp
      expect(sessions[0].requests[0].messageText).toContain('parent prompt');
      expect(sessions[0].requests[1].messageText).toContain('subagent task');
      // The sub-agent's lines carry no isSidechain; its file under subagents/ still marks its turn as the parent agent's
      expect(sessions[0].requests.map(r => r.nonHumanKind)).toEqual([undefined, 'subagent']);
      expect(sessions[0].requests.map(r => r.curiosity?.kind)).toEqual([undefined, 'excluded']);
      expect(sessions[0].requestCount).toBe(2);
      // lastMessageDate extends to the subagent's last assistant timestamp
      expect(sessions[0].lastMessageDate).toBe(new Date('2025-06-15T10:00:31Z').getTime());
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('emits orphan subagent (no parent session) as standalone Claude', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-orphan-test-'));
    const projectsDir = path.join(root, 'projects');
    const projDir = path.join(projectsDir, '-Users-me-proj');
    const subDir = path.join(projDir, 'orphan-sess', 'subagents');
    fs.mkdirSync(subDir, { recursive: true });

    // No parent file — only the subagent under orphan-sess/subagents/
    fs.writeFileSync(
      path.join(subDir, 'agent-1.jsonl'),
      [
        makeUser('orphan task', '2025-06-15T10:00:00Z',
          { sessionId: 'agent-1', entrypoint: 'sdk-ts' }),
        makeAssistant('orphan reply', '2025-06-15T10:00:01Z',
          { input_tokens: 50, output_tokens: 10 }),
      ].map(l => JSON.stringify(l)).join('\n'),
      'utf-8',
    );

    try {
      const result = parseClaudeSessions(projectsDir);
      expect(result).toHaveLength(1);
      const sessions = result[0].sessions;
      expect(sessions).toHaveLength(1);
      // Orphan session takes the parent dir name as its sessionId
      expect(sessions[0].sessionId).toBe('orphan-sess');
      expect(sessions[0].harness).toBe('Claude');
      expect(sessions[0].launcherKind).toBe('programmatic');
      expect(sessions[0].requests).toHaveLength(1);
      expect(sessions[0].requests[0].messageText).toContain('orphan task');
      expect(sessions[0].requests[0].nonHumanKind).toBe('subagent');
      expect(sessions[0].requests[0].curiosity?.kind).toBe('excluded');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // ---- workspace name from the recorded cwd ----

  const encodeClaudeDir = (p: string) => {
    const encoded = p.replaceAll(/[^a-zA-Z0-9]/g, '-');
    return encoded.length > 200 ? `${encoded.slice(0, 200)}-kjgj8i` : encoded;
  };
  const longCwd = `/tmp/${Array.from({ length: 22 }, (_, i) => `segment_${i}`).join('/')}/proj.v1`;

  it.each([
    { label: 'a deleted folder', cwd: '/home/my_name/gone_project', expected: 'gone_project' },
    { label: 'a Windows path read on another OS', cwd: String.raw`C:\Users\me\My App`, expected: 'My App' },
    { label: 'a path Claude truncated to 200 characters', cwd: longCwd, expected: 'proj.v1' },
    { label: 'a session with only sub-agent files', cwd: '/home/my_name/gone_project', expected: 'gone_project', subagentOnly: true },
    { label: 'a drive letter in another case', cwd: String.raw`C:\Users\me\proj`, dir: 'c--Users-me-proj', expected: 'proj' },
    // The project folder's own name is the fallback; it resolves to a folder directly under /home, a home folder: `~`.
    { label: 'a cwd outside the project folder', cwd: '/elsewhere/other', dir: '-home-me-proj', expected: '~' },
  ])('names the workspace from the session cwd for $label', ({ cwd, dir, expected, subagentOnly }) => {
    const root = fs.mkdtempSync(path.join(longTmpDir(), 'claude-cwd-name-'));
    const projDir = path.join(root, 'projects', dir ?? encodeClaudeDir(cwd));
    const sessionDir = subagentOnly ? path.join(projDir, 'sess-1', 'subagents') : projDir;
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(
      path.join(sessionDir, subagentOnly ? 'agent-a1.jsonl' : 's.jsonl'),
      [makeUser('hello', '2025-06-15T10:00:00Z', { cwd }), makeAssistant('hi')].map(l => JSON.stringify(l)).join('\n'),
    );

    try {
      const result = parseClaudeSessions(path.join(root, 'projects'));
      expect(result).toHaveLength(1);
      expect(result[0].workspaceName).toBe(expected);
      expect(result[0].sessions[0].workspaceName).toBe(expected);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // ---- workspace name resolution with characters outside [A-Za-z0-9] ----

  it.each(['my_home_dir', 'my.app', '.config', 'café'])(
    'resolves workspace name when a parent folder is %s', { timeout: 30_000 }, (parentName) => {
      // Claude Code replaces every character outside [A-Za-z0-9] with a hyphen,
      // so the encoded name only matches readdirSync output if we apply the same rule.
      const tmpBase = fs.mkdtempSync(path.join(longTmpDir(), 'claude-enc-'));
      const targetDir = path.join(tmpBase, parentName, 'proj');
      fs.mkdirSync(targetDir, { recursive: true });

      const encodedDirName = targetDir
        .replace(/^([a-zA-Z])(?=:)/, d => d.toLowerCase())
        .replaceAll(/[^a-zA-Z0-9]/g, '-');

      const root = fs.mkdtempSync(path.join(longTmpDir(), 'claude-proj-'));
      const projectsDir = path.join(root, 'projects');
      const projDir = path.join(projectsDir, encodedDirName);
      fs.mkdirSync(projDir, { recursive: true });
      fs.writeFileSync(
        path.join(projDir, 's.jsonl'),
        [makeUser('hello'), makeAssistant('hi')].map(l => JSON.stringify(l)).join('\n'),
      );

      try {
        const result = parseClaudeSessions(projectsDir);
        expect(result).toHaveLength(1);
        expect(result[0].workspaceName).toBe('proj');
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(tmpBase, { recursive: true, force: true });
      }
    },
  );

  // ---- workspace name resolution with spaces ----

  it('resolves workspace name when path contains a folder with spaces', { timeout: 30_000 }, () => {
    // Create a real directory tree with a space in a folder name.
    // longTmpDir() resolves Windows 8.3 short names so the encoded path
    // uses long names that match readdirSync output.
    const tmpBase = fs.mkdtempSync(path.join(longTmpDir(), 'claude-ws-'));
    const spaceParent = path.join(tmpBase, 'My Folder');
    const targetDir = path.join(spaceParent, 'proj');
    fs.mkdirSync(targetDir, { recursive: true });

    // Compute the encoded directory name that Claude Code would produce:
    // lowercase drive letter, then replace :, \, /, and whitespace with -
    const encodedDirName = targetDir
      .replace(/^([a-zA-Z])(?=:)/, d => d.toLowerCase())
      .replace(/[:\\/\s]/g, '-');

    const root = fs.mkdtempSync(path.join(longTmpDir(), 'claude-proj-'));
    const projectsDir = path.join(root, 'projects');
    const projDir = path.join(projectsDir, encodedDirName);
    fs.mkdirSync(projDir, { recursive: true });
    fs.writeFileSync(
      path.join(projDir, 's.jsonl'),
      [makeUser('hello'), makeAssistant('hi')].map(l => JSON.stringify(l)).join('\n'),
    );

    try {
      const result = parseClaudeSessions(projectsDir);
      expect(result).toHaveLength(1);
      expect(result[0].workspaceName).toBe('proj');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it('resolves workspace name when path has space-hyphen-space (OneDrive style)', () => {
    // Simulates paths like C:\Users\me\OneDrive - Microsoft\Documents\proj
    const tmpBase = fs.mkdtempSync(path.join(longTmpDir(), 'claude-od-'));
    const oneDriveDir = path.join(tmpBase, 'OneDrive - Microsoft');
    const docsDir = path.join(oneDriveDir, 'Documents');
    const targetDir = path.join(docsDir, 'myapp');
    fs.mkdirSync(targetDir, { recursive: true });

    const encodedDirName = targetDir
      .replace(/^([a-zA-Z])(?=:)/, d => d.toLowerCase())
      .replace(/[:\\/\s]/g, '-');

    const root = fs.mkdtempSync(path.join(longTmpDir(), 'claude-proj-'));
    const projectsDir = path.join(root, 'projects');
    const projDir = path.join(projectsDir, encodedDirName);
    fs.mkdirSync(projDir, { recursive: true });
    fs.writeFileSync(
      path.join(projDir, 's.jsonl'),
      [makeUser('hello'), makeAssistant('world')].map(l => JSON.stringify(l)).join('\n'),
    );

    try {
      const result = parseClaudeSessions(projectsDir);
      expect(result).toHaveLength(1);
      expect(result[0].workspaceName).toBe('myapp');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it('resolves workspace name through symlinked directories (OneDrive reparse points)', () => {
    // On Windows, "OneDrive - Microsoft" is a reparse point that readdirSync
    // reports as a symlink rather than a directory.  The resolution algorithm
    // must follow symlinks to resolve the project name correctly.
    const tmpBase = fs.mkdtempSync(path.join(longTmpDir(), 'claude-sym-'));
    const realDir = path.join(tmpBase, 'real-onedrive');
    const docsDir = path.join(realDir, 'Documents');
    const targetDir = path.join(docsDir, 'myapp');
    fs.mkdirSync(targetDir, { recursive: true });

    // Create a symlink (junction on Windows) with a space-hyphen-space name
    const symlinkDir = path.join(tmpBase, 'OneDrive - Microsoft');
    if (process.platform === 'win32') {
      fs.symlinkSync(realDir, symlinkDir, 'junction');
    } else {
      fs.symlinkSync(realDir, symlinkDir);
    }

    // The encoded path goes through the symlink, not the real directory
    const symlinkTargetDir = path.join(symlinkDir, 'Documents', 'myapp');
    const encodedDirName = symlinkTargetDir
      .replace(/^([a-zA-Z])(?=:)/, d => d.toLowerCase())
      .replace(/[:\\/\s]/g, '-');

    const root = fs.mkdtempSync(path.join(longTmpDir(), 'claude-proj-'));
    const projectsDir = path.join(root, 'projects');
    const projDir = path.join(projectsDir, encodedDirName);
    fs.mkdirSync(projDir, { recursive: true });
    fs.writeFileSync(
      path.join(projDir, 's.jsonl'),
      [makeUser('hello'), makeAssistant('world')].map(l => JSON.stringify(l)).join('\n'),
    );

    try {
      const result = parseClaudeSessions(projectsDir);
      expect(result).toHaveLength(1);
      expect(result[0].workspaceName).toBe('myapp');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it('extracts skillsUsed from Read tool calls targeting SKILL.md files', () => {
    const assistantWithSkillRead = {
      type: 'assistant',
      timestamp: '2025-06-15T10:00:02Z',
      sessionId: 'sess-1',
      message: {
        role: 'assistant',
        model: 'claude-sonnet-4',
        content: [
          { type: 'tool_use', name: 'Read', input: { file_path: '/home/user/.claude/skills/investigate/SKILL.md' } },
          { type: 'tool_use', name: 'Read', input: { file_path: '/home/user/.claude/skills/browse/SKILL.md' } },
          { type: 'tool_use', name: 'Read', input: { file_path: '/home/user/project/src/main.ts' } },
          { type: 'text', text: 'I read the skill files.' },
        ],
        usage: { input_tokens: 500, output_tokens: 100 },
      },
    };

    withProjectsDir('s.jsonl', [
      makeUser('investigate this bug'),
      assistantWithSkillRead,
    ], (projectsDir) => {
      const session = parseClaudeSessions(projectsDir)[0].sessions[0];
      expect(session.requests).toHaveLength(1);
      expect(session.requests[0].skillsUsed).toContain('investigate');
      expect(session.requests[0].skillsUsed).toContain('browse');
      expect(session.requests[0].skillsUsed).toHaveLength(2);
    });
  });

  it('extracts skillsUsed from Skill tool calls', () => {
    const assistantWithSkillTool = {
      type: 'assistant',
      timestamp: '2025-06-15T10:00:02Z',
      sessionId: 'sess-1',
      message: {
        role: 'assistant',
        model: 'claude-sonnet-4',
        content: [
          { type: 'tool_use', name: 'Skill', input: { skill: 'office-hours', args: 'brainstorm my idea' } },
          { type: 'text', text: 'Running office-hours skill.' },
        ],
        usage: { input_tokens: 500, output_tokens: 100 },
      },
    };

    withProjectsDir('s.jsonl', [
      makeUser('brainstorm this'),
      assistantWithSkillTool,
    ], (projectsDir) => {
      const session = parseClaudeSessions(projectsDir)[0].sessions[0];
      expect(session.requests).toHaveLength(1);
      expect(session.requests[0].skillsUsed).toContain('office-hours');
      expect(session.requests[0].skillsUsed).toHaveLength(1);
      expect(session.requests[0].toolsUsed).toContain('Skill');
    });
  });

  it('deduplicates skills from Skill tool and Read-based detection', () => {
    const assistantWithBoth = {
      type: 'assistant',
      timestamp: '2025-06-15T10:00:02Z',
      sessionId: 'sess-1',
      message: {
        role: 'assistant',
        model: 'claude-sonnet-4',
        content: [
          { type: 'tool_use', name: 'Skill', input: { skill: 'investigate', args: 'debug this' } },
          { type: 'tool_use', name: 'Read', input: { file_path: '/home/user/.claude/skills/investigate/SKILL.md' } },
          { type: 'text', text: 'Investigating.' },
        ],
        usage: { input_tokens: 500, output_tokens: 100 },
      },
    };

    withProjectsDir('s.jsonl', [
      makeUser('debug this'),
      assistantWithBoth,
    ], (projectsDir) => {
      const session = parseClaudeSessions(projectsDir)[0].sessions[0];
      expect(session.requests[0].skillsUsed).toContain('investigate');
      expect(session.requests[0].skillsUsed).toHaveLength(1);
    });
  });

  it('stores the Claude session cwd as workspaceRootPath', () => {
    // The cwd recorded on user records is the project root. Surfacing it as
    // workspaceRootPath lets config-health / SDLC workspace scans resolve the
    // repo for Claude sessions, the same way the Codex parser already does.
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-cwd-test-'));
    withProjectsDir('s.jsonl', [
      makeUser('hello', '2025-06-15T10:00:00Z', { cwd }),
      makeAssistant('hi there'),
    ], (projectsDir) => {
      const session = parseClaudeSessions(projectsDir)[0].sessions[0];
      expect(session.workspaceRootPath).toBe(cwd);
    });
    fs.rmSync(cwd, { recursive: true, force: true });
  });
});

describe('parseClaudeSessions: large transcripts', () => {
  it('parses a transcript over the size limit by leaving out its API request records', { timeout: 60_000 }, () => {
    const blob = 'x'.repeat(1024 * 1024);
    const apiRequests = Array.from({ length: Math.ceil(MAX_FILE_SIZE / blob.length) + 2 }, () => ({ type: 'api-request', body: blob }));
    withProjectsDir('s.jsonl', [
      makeUser('Why?', '2025-06-15T10:00:00Z'),
      ...apiRequests,
      makeAssistant('Because.'),
    ], projectsDir => {
      const file = path.join(projectsDir, '-Users-me-proj', 's.jsonl');
      expect(fs.statSync(file).size).toBeGreaterThan(MAX_FILE_SIZE);
      const requests = parseClaudeSessions(projectsDir)[0].sessions[0].requests;
      expect(requests.map(request => [request.messageText, request.responseText])).toEqual([['Why?', 'Because.']]);
    });
  });

  it('leaves out API request records whatever the key order, and keeps a prompt that mentions one', { timeout: 60_000 }, () => {
    const blob = 'x'.repeat(1024 * 1024);
    const apiRequests = Array.from({ length: Math.ceil(MAX_FILE_SIZE / blob.length) + 2 }, (_, i) => (
      { timestamp: '2025-06-15T10:00:01Z', uuid: `req-${i}`, type: 'api-request', body: blob }));
    const mention = 'Why does {"type":"api-request"} show up?';
    withProjectsDir('s.jsonl', [
      makeUser(mention, '2025-06-15T10:00:00Z'),
      ...apiRequests,
      makeAssistant('Because.'),
    ], projectsDir => {
      const file = path.join(projectsDir, '-Users-me-proj', 's.jsonl');
      expect(fs.statSync(file).size).toBeGreaterThan(MAX_FILE_SIZE);
      const requests = parseClaudeSessions(projectsDir)[0].sessions[0].requests;
      expect(requests.map(request => [request.messageText, request.responseText])).toEqual([[mention, 'Because.']]);
    });
  });
});

describe('parseClaudeSessions: long lines and inline data', () => {
  it('leaves out a line over the size limit and keeps the prompts before and after it', { timeout: 60_000 }, () => {
    const long = 'x'.repeat(MAX_FILE_SIZE + 1);
    withProjectsDir('s.jsonl', [
      makeUser('Before', '2025-06-15T10:00:00Z'),
      makeAssistant('First answer.', '2025-06-15T10:00:01Z'),
      makeUser(long, '2025-06-15T10:00:02Z'),
      // An API request record is left out anyway, so dropping one for its length is not reported.
      { type: 'api-request', body: long },
      makeUser('After', '2025-06-15T10:00:03Z', {
        message: { role: 'user', content: [{ type: 'text', text: 'After' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo' } }] },
      }),
      makeAssistant('Second answer.', '2025-06-15T10:00:04Z'),
    ], projectsDir => {
      resetParseWarnings();
      const requests = parseClaudeSessions(projectsDir)[0].sessions[0].requests;
      expect(requests.map(request => [request.messageText, request.responseText])).toEqual([
        ['Before', 'First answer.'],
        ['After', 'Second answer.'],
      ]);
      expect(getParseWarningCounts()).toEqual({ skippedFiles: 1, skippedLines: 1 });
      expect(getParseWarnings()).toEqual([expect.objectContaining({ scope: 'parser-claude', reason: 'left out 1 line(s) over 50 MB' })]);
      // The image lookup skips the same line, so the request's id still finds its image.
      const file = path.join(projectsDir, '-Users-me-proj', 's.jsonl');
      expect(extractClaudeImageReferences(file, requests[1].requestId).images.map(image => image.data)).toEqual(['iVBORw0KGgo']);
    });
  });

  it('keeps the text and image count of a prompt with inline images after blanking their data', () => {
    const data = 'iVBORw0KGgo'.repeat(200);
    const image = (bytes: string): object => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: bytes } });
    const prompt = makeUser('Look at these', '2025-06-15T10:00:00Z', {
      message: { role: 'user', content: [{ type: 'text', text: 'Look at these' }, image(data), image(data)] },
    });
    // The second image is written with spaces around the colon, as another serializer might.
    const line = JSON.stringify(prompt).replace(`"data":"${data}"}}]`, `"data" : "${data}"}}]`);
    expect(line).toContain('"data" : "');
    withProjectsDir('s.jsonl', [line, makeAssistant('Two screenshots.')], projectsDir => {
      resetParseWarnings();
      const [request] = parseClaudeSessions(projectsDir)[0].sessions[0].requests;
      expect(request.messageText).toBe('Look at these');
      expect(request.responseText).toBe('Two screenshots.');
      expect(request.variableKinds).toEqual({ image: 2 });
      expect(getParseWarningCounts()).toEqual({ skippedFiles: 0, skippedLines: 0 });
      // The image viewer reads the file itself, so it still gets the bytes.
      const file = path.join(projectsDir, '-Users-me-proj', 's.jsonl');
      expect(extractClaudeImageReferences(file, request.requestId).images.map(image => image.data)).toEqual([data, data]);
    });
  });
});

describe('parseClaudeSessions: who sent a turn', () => {
  const human = { origin: { kind: 'human' }, version: '2.1.300' };

  it('keeps SDK prompts typed and leaves out scheduled runs', () => {
    withProjectsDir('s.jsonl', [
      makeUser('Why?', '2025-06-15T09:59:00Z', human),
      makeAssistant('Because.', '2025-06-15T09:59:02Z'),
      makeUser('Reply with exactly: ok', '2025-06-15T10:00:00Z', { version: '2.1.300', promptSource: 'sdk', turnOrigin: 'sdk' }),
      makeAssistant('ok'),
      makeUser('Check the hosts.', '2025-06-15T10:01:00Z', { version: '2.1.300', promptSource: 'system', turnOrigin: 'scheduled', isMeta: true }),
      makeAssistant('All up.', '2025-06-15T10:01:02Z'),
    ], projectsDir => {
      expect(parseClaudeSessions(projectsDir)[0].sessions[0].requests.map(request => request.nonHumanKind)).toEqual([undefined, undefined, 'system']);
    });
  });

  it('counts a prompt typed while the agent was busy, and leaves out queued notifications', () => {
    const queued = (uuid: string, origin: object, prompt: unknown, ts: string) => ({
      type: 'attachment', uuid, timestamp: ts, sessionId: 'sess-1', cwd: '/Users/me/proj', ...human,
      attachment: { type: 'queued_command', prompt, commandMode: 'prompt', origin },
    });
    withProjectsDir('s.jsonl', [
      makeUser('Fix the parser.', '2025-06-15T10:00:00Z', { uuid: 'u1', ...human }),
      makeToolAssistant('Read', { file_path: '/Users/me/proj/a.ts' }, '2025-06-15T10:00:01Z', 'tu-1'),
      makeToolResultUser('2025-06-15T10:00:02Z'),
      queued('q1', { kind: 'human' }, [{ type: 'text', text: 'Also check the tests.' }], '2025-06-15T10:00:03Z'),
      queued('q2', { kind: 'task-notification' }, '<task-notification>done</task-notification>', '2025-06-15T10:00:04Z'),
      makeAssistant('Both done.', '2025-06-15T10:00:05Z'),
    ], projectsDir => {
      const requests = parseClaudeSessions(projectsDir)[0].sessions[0].requests;
      expect(requests.map(request => [request.userEventId, request.messageText, request.nonHumanKind])).toEqual([
        ['u1', 'Fix the parser.', undefined],
        ['q1', 'Also check the tests.', undefined],
      ]);
      expect(requests[0].referencedFiles).toEqual(['/Users/me/proj/a.ts']);
      expect(requests[1].responseText).toBe('Both done.');
    });
  });

  it('takes IDE context out of the typed text and keeps the turn', () => {
    withProjectsDir('s.jsonl', [
      makeUser('<ide_opened_file>The user opened the file /Users/me/proj/a.md in the IDE.</ide_opened_file>\nTidy this.', '2025-06-15T10:00:00Z', human),
      makeAssistant('Tidied.'),
      makeUser('<ide_selection>The user selected lines 1 to 2.</ide_selection>', '2025-06-15T10:01:00Z', human),
      makeAssistant('Seen.', '2025-06-15T10:01:02Z'),
    ], projectsDir => {
      const requests = parseClaudeSessions(projectsDir)[0].sessions[0].requests;
      expect(requests.map(request => [request.messageText, request.nonHumanKind])).toEqual([['Tidy this.', undefined], ['', undefined]]);
    });
  });
});

describe('parseClaudeSessions: each transcript and turn counted once', () => {
  function withProjects(files: Record<string, object[]>, run: (projectsDir: string) => void): void {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-parser-test-'));
    const projectsDir = path.join(root, 'projects');
    for (const [relative, lines] of Object.entries(files)) {
      const file = path.join(projectsDir, ...relative.split('/'));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, lines.map(l => JSON.stringify(l)).join('\n'), 'utf-8');
    }
    try { run(projectsDir); } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }

  it('parses a transcript hard-linked into two project folders once, from its working folder', () => {
    withProjects({
      '-Users-me-proj/s1.jsonl': [makeUser('Why?', '2025-06-15T10:00:00Z', { uuid: 'u1', sessionId: 's1' }), makeAssistant('Because.')],
      '-Users-me-notes/s1/subagents/agent-a.jsonl': [makeUser('Find it.', '2025-06-15T10:00:05Z', { uuid: 'sub1', sessionId: 's1' }), makeAssistant('Found.')],
    }, projectsDir => {
      fs.linkSync(path.join(projectsDir, '-Users-me-proj', 's1.jsonl'), path.join(projectsDir, '-Users-me-notes', 's1.jsonl'));
      const sessions = parseClaudeSessions(projectsDir).flatMap(result => result.sessions);
      expect(sessions.map(session => [session.workspaceId, session.sessionId])).toEqual([['claude--Users-me-proj', 's1']]);
      expect(sessions[0].requests.map(request => [request.userEventId, request.nonHumanKind])).toEqual([['u1', undefined], ['sub1', 'subagent']]);
    });
  });

  it('parses a hard-linked transcript over the size limit from its working folder', { timeout: 60_000 }, () => {
    const blob = 'x'.repeat(1024 * 1024);
    const apiRequests = Array.from({ length: Math.ceil(MAX_FILE_SIZE / blob.length) + 2 }, () => ({ type: 'api-request', body: blob }));
    withProjects({
      '-Users-me-proj/s1.jsonl': [makeUser('Why?', '2025-06-15T10:00:00Z', { uuid: 'u1', sessionId: 's1' }), ...apiRequests, makeAssistant('Because.')],
    }, projectsDir => {
      fs.mkdirSync(path.join(projectsDir, '-Users-me-notes'));
      fs.linkSync(path.join(projectsDir, '-Users-me-proj', 's1.jsonl'), path.join(projectsDir, '-Users-me-notes', 's1.jsonl'));
      expect(fs.statSync(path.join(projectsDir, '-Users-me-notes', 's1.jsonl')).size).toBeGreaterThan(MAX_FILE_SIZE);
      const sessions = parseClaudeSessions(projectsDir).flatMap(result => result.sessions);
      expect(sessions.map(session => [session.workspaceId, session.sessionId, session.requests.length])).toEqual([['claude--Users-me-proj', 's1', 1]]);
    });
  });

  it('counts a turn replayed into a forked transcript once', () => {
    withProjects({
      '-Users-me-proj/a.jsonl': [makeUser('First.', '2025-06-15T10:00:00Z', { uuid: 'u1', sessionId: 'a' }), makeAssistant('Done.')],
      '-Users-me-proj/b.jsonl': [
        makeUser('First.', '2025-06-15T10:00:00Z', { uuid: 'u1', sessionId: 'b' }), makeAssistant('Done.'),
        makeUser('Second.', '2025-06-15T11:00:00Z', { uuid: 'u2', sessionId: 'b' }), makeAssistant('Done.', '2025-06-15T11:00:02Z'),
      ],
    }, projectsDir => {
      const requests = parseClaudeSessions(projectsDir).flatMap(result => result.sessions).flatMap(session => session.requests);
      expect(requests.map(request => request.userEventId).sort()).toEqual(['u1', 'u2']);
    });
  });

  it('keeps a turn in the transcript it was typed in, even when the fork sorts first by name', () => {
    withProjects({
      '-Users-me-proj/f-original.jsonl': [makeUser('First.', '2025-06-15T10:00:00Z', { uuid: 'u1', sessionId: 'f-original' }), makeAssistant('Done.')],
      '-Users-me-proj/a-fork.jsonl': [
        { type: 'queue-operation', timestamp: '2025-06-15T11:00:00Z', sessionId: 'a-fork' },
        makeUser('First.', '2025-06-15T10:00:00Z', { uuid: 'u1', sessionId: 'a-fork' }), makeAssistant('Done.'),
        makeUser('Second.', '2025-06-15T11:00:01Z', { uuid: 'u2', sessionId: 'a-fork' }), makeAssistant('Done.', '2025-06-15T11:00:02Z'),
      ],
    }, projectsDir => {
      const sessions = parseClaudeSessions(projectsDir).flatMap(result => result.sessions);
      expect(sessions.map(session => [session.sessionId, session.requests.map(request => request.userEventId)]).sort()).toEqual([
        ['a-fork', ['u2']], ['f-original', ['u1']],
      ]);
    });
  });

  it('keeps a turn in the transcript it was typed in when a copy in another project folder is parsed first', () => {
    withProjects({
      '-Users-me-proj/original.jsonl': [makeUser('First.', '2025-06-15T10:00:00Z', { uuid: 'u1', sessionId: 'original' }), makeAssistant('Done.')],
      '-Users-me-a/copy.jsonl': [
        { type: 'queue-operation', timestamp: '2025-06-15T11:00:00Z', sessionId: 'copy' },
        makeUser('First.', '2025-06-15T10:00:00Z', { uuid: 'u1', sessionId: 'copy' }), makeAssistant('Done.'),
        makeUser('Second.', '2025-06-15T11:00:01Z', { uuid: 'u2', sessionId: 'copy' }), makeAssistant('Done.', '2025-06-15T11:00:02Z'),
      ],
    }, projectsDir => {
      const sessions = parseClaudeSessions(projectsDir).flatMap(result => result.sessions);
      expect(sessions.map(session => [session.workspaceId, session.sessionId, session.requests.map(request => request.userEventId)]).sort()).toEqual([
        ['claude--Users-me-a', 'copy', ['u2']], ['claude--Users-me-proj', 'original', ['u1']],
      ]);
    });
  });

  it('keeps a turn in the older file when a copy starts at the same time and sorts first by name', ({ skip }) => {
    withProjects({
      '-Users-me-proj/z-original.jsonl': [makeUser('First.', '2025-06-15T10:00:00Z', { uuid: 'u1', sessionId: 'z-original' }), makeAssistant('Done.')],
    }, projectsDir => {
      const original = path.join(projectsDir, '-Users-me-proj', 'z-original.jsonl');
      const copy = path.join(projectsDir, '-Users-me-proj', 'a-copy.jsonl');
      // Made later, and its first line keeps the original's timestamp.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      fs.writeFileSync(copy, [
        makeUser('First.', '2025-06-15T10:00:00Z', { uuid: 'u1', sessionId: 'a-copy' }), makeAssistant('Done.'),
        makeUser('Second.', '2025-06-15T11:00:01Z', { uuid: 'u2', sessionId: 'a-copy' }), makeAssistant('Done.', '2025-06-15T11:00:02Z'),
      ].map(l => JSON.stringify(l)).join('\n'), 'utf-8');
      const birth = (file: string) => fs.statSync(file, { bigint: true }).birthtimeNs;
      if (!birth(original) || birth(copy) <= birth(original)) skip('this file system does not record distinct birth times');
      const sessions = parseClaudeSessions(projectsDir).flatMap(result => result.sessions);
      expect(sessions.map(session => [session.sessionId, session.requests.map(request => request.userEventId)]).sort()).toEqual([
        ['a-copy', ['u2']], ['z-original', ['u1']],
      ]);
    });
  });

  it('keeps the detail source of a session whose folder was copied, when the copy is parsed last', ({ skip }) => {
    const lines = [makeUser('First.', '2025-06-15T10:00:00Z', { uuid: 'u1', sessionId: 's1' }), makeAssistant('Done.')];
    withProjects({ '-Users-me-old/s1.jsonl': lines }, projectsDir => {
      const original = path.join(projectsDir, '-Users-me-old', 's1.jsonl');
      const copy = path.join(projectsDir, '-Users-me-new', 's1.jsonl');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      fs.mkdirSync(path.dirname(copy));
      fs.copyFileSync(original, copy);
      const birth = (file: string) => fs.statSync(file, { bigint: true }).birthtimeNs;
      if (!birth(original) || birth(copy) <= birth(original)) skip('this file system does not record distinct birth times');
      const readdirSync = fs.readdirSync;
      const lastNew = vi.spyOn(fs, 'readdirSync').mockImplementation(((dir: fs.PathLike, options?: { withFileTypes: true }) => {
        const entries = readdirSync(dir, options as { withFileTypes: true });
        return dir === projectsDir ? entries.sort((a, b) => b.name.localeCompare(a.name)) : entries;
      }) as typeof fs.readdirSync);
      try {
        const sources = new Map<string, SessionSource>();
        const sessions = parseClaudeSessions(projectsDir, undefined, sources).flatMap(result => result.sessions);
        expect(sessions.map(session => [session.workspaceId, session.sessionId])).toEqual([['claude--Users-me-old', 's1']]);
        expect(sources.get('s1')?.filePath).toBe(original);
        expect(loadSourceSession(sources.get('s1')!, 's1')?.requests.map(request => request.userEventId)).toEqual(['u1']);
      } finally {
        lastNew.mockRestore();
      }
    });
  });

  it('parses a transcript whose first lines could not be read for ordering', () => {
    withProjects({
      '-Users-me-proj/a.jsonl': [makeUser('First.', '2025-06-15T10:00:00Z', { uuid: 'u1', sessionId: 'a' }), makeAssistant('Done.')],
    }, projectsDir => {
      // Only the first open fails: the read that orders the transcript, not the parse that follows.
      const openSync = vi.spyOn(fs, 'openSync').mockImplementationOnce(() => {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      });
      try {
        const sessions = parseClaudeSessions(projectsDir).flatMap(result => result.sessions);
        expect(sessions.map(session => session.sessionId)).toEqual(['a']);
      } finally {
        openSync.mockRestore();
      }
    });
  });

  it('keeps a turn in a transcript over the size limit that a later fork replays', { timeout: 60_000 }, () => {
    const blob = 'x'.repeat(1024 * 1024);
    const apiRequests = Array.from({ length: Math.ceil(MAX_FILE_SIZE / blob.length) + 2 }, () => ({ type: 'api-request', body: blob }));
    withProjects({
      '-Users-me-proj/f-original.jsonl': [
        makeUser('First.', '2025-06-15T10:00:00Z', { uuid: 'u1', sessionId: 'f-original' }), ...apiRequests, makeAssistant('Done.'),
      ],
      '-Users-me-proj/a-fork.jsonl': [
        { type: 'queue-operation', timestamp: '2025-06-15T11:00:00Z', sessionId: 'a-fork' },
        makeUser('First.', '2025-06-15T10:00:00Z', { uuid: 'u1', sessionId: 'a-fork' }), makeAssistant('Done.'),
        makeUser('Second.', '2025-06-15T11:00:01Z', { uuid: 'u2', sessionId: 'a-fork' }), makeAssistant('Done.', '2025-06-15T11:00:02Z'),
      ],
    }, projectsDir => {
      expect(fs.statSync(path.join(projectsDir, '-Users-me-proj', 'f-original.jsonl')).size).toBeGreaterThan(MAX_FILE_SIZE);
      const sessions = parseClaudeSessions(projectsDir).flatMap(result => result.sessions);
      expect(sessions.map(session => [session.sessionId, session.requests.map(request => request.userEventId)]).sort()).toEqual([
        ['a-fork', ['u2']], ['f-original', ['u1']],
      ]);
    });
  });

  it('orders a transcript by its first timestamp after a line over the size limit', { timeout: 60_000 }, () => {
    withProjects({
      '-Users-me-proj/f-original.jsonl': [
        // Left out, so its later timestamp doesn't date the transcript after the fork.
        { type: 'api-request', timestamp: '2025-06-15T12:00:00Z', body: 'x'.repeat(MAX_FILE_SIZE + 1) },
        makeUser('First.', '2025-06-15T10:00:00Z', { uuid: 'u1', sessionId: 'f-original' }), makeAssistant('Done.'),
      ],
      '-Users-me-proj/a-fork.jsonl': [
        { type: 'queue-operation', timestamp: '2025-06-15T11:00:00Z', sessionId: 'a-fork' },
        makeUser('First.', '2025-06-15T10:00:00Z', { uuid: 'u1', sessionId: 'a-fork' }), makeAssistant('Done.'),
        makeUser('Second.', '2025-06-15T11:00:01Z', { uuid: 'u2', sessionId: 'a-fork' }), makeAssistant('Done.', '2025-06-15T11:00:02Z'),
      ],
    }, projectsDir => {
      const sessions = parseClaudeSessions(projectsDir).flatMap(result => result.sessions);
      expect(sessions.map(session => [session.sessionId, session.requests.map(request => request.userEventId)]).sort()).toEqual([
        ['a-fork', ['u2']], ['f-original', ['u1']],
      ]);
    });
  });

  it('counts and shows a user line repeated within a transcript once', () => {
    withProjects({
      '-Users-me-proj/a.jsonl': [
        makeUser('First.', '2025-06-15T10:00:00Z', { uuid: 'u1', sessionId: 'a' }), makeAssistant('Done.'),
        makeUser('First.', '2025-06-15T10:00:00Z', { uuid: 'u1', sessionId: 'a' }), makeAssistant('Done.'),
      ],
    }, projectsDir => {
      const sources = new Map<string, SessionSource>();
      const [session] = parseClaudeSessions(projectsDir, undefined, sources).flatMap(result => result.sessions);
      expect(session.requests.map(request => request.userEventId)).toEqual(['u1']);
      expect(loadSourceSession(sources.get('a')!, 'a')?.requests.map(request => request.userEventId)).toEqual(['u1']);
    });
  });

  it("leaves a fork's replayed turns out of its reloaded session", () => {
    withProjects({
      '-Users-me-proj/original.jsonl': [makeUser('First.', '2025-06-15T10:00:00Z', { uuid: 'u1', sessionId: 'original' }), makeAssistant('Done.')],
      '-Users-me-proj/fork.jsonl': [
        { type: 'queue-operation', timestamp: '2025-06-15T11:00:00Z', sessionId: 'fork' },
        makeUser('First.', '2025-06-15T10:00:00Z', { uuid: 'u1', sessionId: 'fork' }), makeAssistant('Done.'),
        makeUser('Second.', '2025-06-15T11:00:01Z', { uuid: 'u2', sessionId: 'fork' }), makeAssistant('Done.', '2025-06-15T11:00:02Z'),
      ],
    }, projectsDir => {
      const sources = new Map<string, SessionSource>();
      const parsed = parseClaudeSessions(projectsDir, undefined, sources).flatMap(result => result.sessions);
      const reloaded = (sessionId: string) => loadSourceSession(sources.get(sessionId)!, sessionId);
      expect(reloaded('fork')?.requests.map(request => request.userEventId)).toEqual(['u2']);
      expect(reloaded('original')?.requests.map(request => request.userEventId)).toEqual(['u1']);
      // Each is dated from its own first turn, not from the turn the fork replays.
      for (const [sessionId, start] of [['fork', '2025-06-15T11:00:01Z'], ['original', '2025-06-15T10:00:00Z']]) {
        expect(parsed.find(session => session.sessionId === sessionId)?.creationDate).toBe(Date.parse(start));
        expect(reloaded(sessionId)?.creationDate).toBe(Date.parse(start));
      }
    });
  });
});
