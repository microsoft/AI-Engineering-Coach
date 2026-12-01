/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  stripSessionsForMemory,
  computeDirMetas,
  computeDirMetasAsync,
  findStaleDirs,
  getMemoryCache,
  setMemoryCache,
  loadSidebarStats,
  saveSidebarStats,
  clearCache,
  DirMetas,
  ParseResult,
  flushCacheWrites,
  loadCacheData,
  saveCacheData,
} from './cache';
import { getCacheDir } from './cache-paths';
import { Session, TodoItem } from './types';
import { createRequest, createSession, stripSingleSession } from './parser-shared';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-engineer-coach-cache-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeSession(): Session {
  return createSession({
    sessionId: 's1',
    workspaceId: 'ws1',
    workspaceName: 'workspace',
    harness: 'Local Agent',
    requests: [createRequest({
      requestId: 'r1',
      messageText: 'a'.repeat(800),
      responseText: 'b'.repeat(1200),
      toolConfirmations: [{ toolId: 'terminal', confirmationType: 1, isTerminal: true, commandLine: 'npm test' }],
      todoSnapshot: [{ id: 1, title: 'ship fix', status: 'in-progress' }],
    })],
  });
}

describe('stripSessionsForMemory', () => {
  it('truncates request text and clears detail-only fields', () => {
    const sessions = [makeSession()];

    stripSessionsForMemory(sessions);

    const request = sessions[0].requests[0];
    expect(request.messageText.length).toBe(500);
    expect(request.responseText).toBe('');
    expect(request.toolConfirmations).toHaveLength(1);
    expect(request.toolConfirmations[0].commandLine).toBe('npm test');
    expect(request.todoSnapshot).toEqual([{ id: 1, title: 'ship fix', status: 'in-progress' }]);
  });

  it('preserves analytics metadata needed after stripping', () => {
    const sessions = [makeSession()];
    const request = sessions[0].requests[0];
    const originalMessageLength = request.messageLength;
    const originalResponseLength = request.responseLength;
    const originalWorkType = request.workType;
    request.webDomains = ['docs.python.org'];
    request.nonHumanKind = 'autopilot';

    stripSessionsForMemory(sessions);

    expect(request.messageLength).toBe(originalMessageLength);
    expect(request.responseLength).toBe(originalResponseLength);
    expect(request.workType).toBe(originalWorkType);
    expect(request.webDomains).toEqual(['docs.python.org']);
    expect(request.nonHumanKind).toBe('autopilot');
    expect(request.aiCode).toEqual([]);
    expect(request.userCode).toEqual([]);
  });

  it('does not truncate short messages', () => {
    const session = createSession({
      sessionId: 's2',
      workspaceId: 'ws2',
      workspaceName: 'workspace',
      harness: 'Local Agent',
      requests: [createRequest({ requestId: 'r2', messageText: 'short msg', responseText: 'short resp' })],
    });
    stripSessionsForMemory([session]);
    expect(session.requests[0].messageText).toBe('short msg');
    expect(session.requests[0].responseText).toBe('');
  });
});

describe('stripSingleSession', () => {
  it('truncates messageText to 500 chars and clears responseText', () => {
    const session = makeSession();
    stripSingleSession(session);
    const request = session.requests[0];
    expect(request.messageText.length).toBe(500);
    expect(request.responseText).toBe('');
  });

  it('keeps only the id, title and status of each to-do item, which Context Management reads', () => {
    const session = makeSession();
    const request = session.requests[0];
    request.todoSnapshot = [{ id: 1, title: 'ship fix', status: 'in-progress', description: 'x'.repeat(5000) } as TodoItem];
    stripSingleSession(session);
    expect(request.todoSnapshot).toEqual([{ id: 1, title: 'ship fix', status: 'in-progress' }]);
  });

  it('preserves length metadata and structured fields', () => {
    const session = makeSession();
    const request = session.requests[0];
    const originalMessageLength = request.messageLength;
    const originalResponseLength = request.responseLength;
    stripSingleSession(session);
    expect(request.messageLength).toBe(originalMessageLength);
    expect(request.responseLength).toBe(originalResponseLength);
    expect(request.toolConfirmations).toHaveLength(1);
    expect(request.toolConfirmations[0].commandLine).toBe('npm test');
  });

  it('is idempotent (a second call changes nothing)', () => {
    const session = makeSession();
    stripSingleSession(session);
    const afterFirst = JSON.stringify(session);
    stripSingleSession(session);
    expect(JSON.stringify(session)).toBe(afterFirst);
  });

  it('handles an empty requests array', () => {
    const session = createSession({
      sessionId: 's3',
      workspaceId: 'ws3',
      workspaceName: 'workspace',
      harness: 'Local Agent',
      requests: [],
    });
    expect(() => stripSingleSession(session)).not.toThrow();
  });
});

describe('cache written by an earlier parser', () => {
  it('re-parses a version 31 cache, whose Copilot waits lack the answer’s own time and request ID (E4)', async () => {
    clearCache();
    const session = makeSession();
    session.requests[0].userWaits = [{ start: 1, end: 5, kind: 'question', answered: true }];
    const result: ParseResult = { workspaces: new Map(), sessions: [session], editLocIndex: new Map(), sessionSourceIndex: new Map() };
    const dirMetas: DirMetas = { '/logs/ws1': { chatCount: 1, chatMaxMtime: 1, editCount: 0, editMaxMtime: 0 } };
    await saveCacheData(result, dirMetas);
    await flushCacheWrites();
    expect((await loadCacheData())?.result.sessions.length).toBe(1);
    // The same files as the previous build wrote them: its version number, unchanged fingerprints.
    const metaFile = path.join(getCacheDir(), 'meta.json');
    fs.writeFileSync(metaFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(metaFile, 'utf-8')) as object, version: 31 }));
    expect(await loadCacheData()).toBeNull();
    clearCache();
  });

  it('re-parses a version 32 cache, whose Copilot waits beside editor chats took a later question reusing an answered one’s ID for answered', async () => {
    clearCache();
    const editor = makeSession();
    const cli = createSession({
      sessionId: 'cli-beside-editor', workspaceId: 'ws1', workspaceName: 'workspace', harness: 'GitHub Copilot CLI',
      requests: [createRequest({ requestId: 'r1', timestamp: 1, messageText: 'go', responseText: '',
        userWaits: [{ start: 2, end: 3, kind: 'question', answered: true, answeredAt: 3 }, { start: 5, end: 6, kind: 'question', answered: true, answeredAt: 3 }] })],
    });
    const result: ParseResult = {
      workspaces: new Map(), sessions: [editor, cli], editLocIndex: new Map(),
      sessionSourceIndex: new Map([[cli.sessionId, { kind: 'cli-events', filePath: '/logs/ws1/copilot/events.jsonl', workspaceId: 'ws1', workspaceName: 'workspace', harness: 'GitHub Copilot CLI' }]]),
    };
    await saveCacheData(result, { '/logs/ws1': { chatCount: 1, chatMaxMtime: 1, editCount: 0, editMaxMtime: 0 } });
    await flushCacheWrites();
    expect((await loadCacheData())?.result.sessions.length).toBe(2);
    const metaFile = path.join(getCacheDir(), 'meta.json');
    fs.writeFileSync(metaFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(metaFile, 'utf-8')) as object, version: 32 }));
    expect(await loadCacheData()).toBeNull();
    clearCache();
  });

  it('re-parses a version 34 cache, whose VS Code requests lost their to-do lists', async () => {
    clearCache();
    const result: ParseResult = { workspaces: new Map(), sessions: [makeSession()], editLocIndex: new Map(), sessionSourceIndex: new Map() };
    await saveCacheData(result, { '/logs/ws1': { chatCount: 1, chatMaxMtime: 1, editCount: 0, editMaxMtime: 0 } });
    await flushCacheWrites();
    expect((await loadCacheData())?.result.sessions.length).toBe(1);
    const metaFile = path.join(getCacheDir(), 'meta.json');
    fs.writeFileSync(metaFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(metaFile, 'utf-8')) as object, version: 34 }));
    expect(await loadCacheData()).toBeNull();
    clearCache();
  });
});

describe('computeDirMetas', () => {
  it('computes fingerprints for workspace dirs with chatSessions', () => {
    const logsDir = makeTempDir();
    const wsDir = path.join(logsDir, 'workspace1');
    const chatDir = path.join(wsDir, 'chatSessions');
    fs.mkdirSync(chatDir, { recursive: true });
    fs.writeFileSync(path.join(chatDir, 'session1.json'), '{}');
    fs.writeFileSync(path.join(chatDir, 'session2.jsonl'), '{}');
    fs.writeFileSync(path.join(chatDir, 'readme.txt'), 'ignore');

    const metas = computeDirMetas([logsDir]);
    expect(metas[wsDir]).toBeDefined();
    expect(metas[wsDir].chatCount).toBe(2); // only .json/.jsonl
  });

  it('counts chatEditingSessions dirs', () => {
    const logsDir = makeTempDir();
    const wsDir = path.join(logsDir, 'workspace1');
    const editDir = path.join(wsDir, 'chatEditingSessions');
    fs.mkdirSync(path.join(editDir, 'edit1'), { recursive: true });
    fs.mkdirSync(path.join(editDir, 'edit2'), { recursive: true });
    fs.mkdirSync(path.join(wsDir, 'chatSessions'), { recursive: true });

    const metas = computeDirMetas([logsDir]);
    expect(metas[wsDir].editCount).toBe(2);
  });

  it('invalidates edit fingerprints when an existing state.json is rewritten', async () => {
    const logsDir = makeTempDir();
    const wsDir = path.join(logsDir, 'workspace1');
    const stateFile = path.join(wsDir, 'chatEditingSessions', 'edit1', 'state.json');
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.mkdirSync(path.join(wsDir, 'chatSessions'), { recursive: true });
    fs.writeFileSync(stateFile, '{}');
    const before = computeDirMetas([logsDir])[wsDir].editMaxMtime;
    const future = new Date(Date.now() + 60_000);
    fs.utimesSync(stateFile, future, future);

    const syncAfter = computeDirMetas([logsDir])[wsDir].editMaxMtime;
    const asyncAfter = (await computeDirMetasAsync([logsDir]))[wsDir].editMaxMtime;

    expect(syncAfter).toBeGreaterThan(before);
    expect(asyncAfter).toBe(syncAfter);
  });
});

describe('computeDirMetas with a Copilot CLI log beside the chats', () => {
  it('marks a workspace stale when the Copilot CLI log beside its chats, or that log’s sidecar, changes or goes (B9)', async () => {
    const logsDir = makeTempDir();
    const wsDir = path.join(logsDir, 'workspace1');
    fs.mkdirSync(path.join(wsDir, 'chatSessions'), { recursive: true });
    const events = path.join(wsDir, 'events.jsonl');
    fs.writeFileSync(events, '{"type":"session.start"}\n');
    const before = computeDirMetas([logsDir]);
    expect(await computeDirMetasAsync([logsDir])).toEqual(before);
    const stale = () => [...findStaleDirs(computeDirMetas([logsDir]), before).stale];
    // Another turn appended: the chat folders are unchanged, the log isn't.
    fs.appendFileSync(events, '{"type":"user.message"}\n');
    expect(stale()).toEqual([wsDir]);
    fs.writeFileSync(path.join(wsDir, 'workspace.yaml'), 'client_name: github/cli\n');
    const withSidecar = computeDirMetas([logsDir]);
    const future = new Date(Date.now() + 60_000);
    fs.utimesSync(path.join(wsDir, 'workspace.yaml'), future, future);
    expect([...findStaleDirs(computeDirMetas([logsDir]), withSidecar).stale]).toEqual([wsDir]);
    fs.rmSync(events);
    expect(stale()).toEqual([wsDir]);
  });
});

describe('computeDirMetas for other directories', () => {
  it('fingerprints each Copilot CLI/App session folder that has a log, and marks only a changed one stale', async () => {
    const cliDir = path.join(makeTempDir(), '.copilot', 'session-state');
    const active = path.join(cliDir, 'active');
    const idle = path.join(cliDir, 'idle');
    for (const dir of [active, idle]) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'events.jsonl'), '{"type":"session.start"}\n');
    }
    fs.mkdirSync(path.join(cliDir, 'no-log'));

    const before = computeDirMetas([cliDir]);
    expect(Object.keys(before).sort()).toEqual([active, idle]);
    expect(await computeDirMetasAsync([cliDir])).toEqual(before);
    fs.appendFileSync(path.join(active, 'events.jsonl'), '{"type":"user.message"}\n');
    expect([...findStaleDirs(computeDirMetas([cliDir]), before).stale]).toEqual([active]);
  });

  it('skips Xcode directories', () => {
    const logsDir = makeTempDir();
    const xcodeDir = path.join(logsDir, '.config', 'github-copilot', 'xcode');
    fs.mkdirSync(path.join(xcodeDir, 'workspace1', 'chatSessions'), { recursive: true });

    const metas = computeDirMetas([xcodeDir]);
    expect(Object.keys(metas)).toHaveLength(0);
  });

  it('handles non-existent logsDirs gracefully', () => {
    const metas = computeDirMetas(['/non/existent/path']);
    expect(Object.keys(metas)).toHaveLength(0);
  });
});

describe('computeDirMetasAsync', () => {
  it('produces same results as sync version', async () => {
    const logsDir = makeTempDir();
    const wsDir = path.join(logsDir, 'workspace1');
    const chatDir = path.join(wsDir, 'chatSessions');
    fs.mkdirSync(chatDir, { recursive: true });
    fs.writeFileSync(path.join(chatDir, 'session1.json'), '{}');

    const syncMetas = computeDirMetas([logsDir]);
    const asyncMetas = await computeDirMetasAsync([logsDir]);
    expect(asyncMetas[wsDir].chatCount).toBe(syncMetas[wsDir].chatCount);
  });
});

describe('findStaleDirs', () => {
  it('detects stale dirs when metas differ', () => {
    const current: DirMetas = {
      '/ws1': { chatCount: 3, chatMaxMtime: 200, editCount: 1, editMaxMtime: 100 },
      '/ws2': { chatCount: 1, chatMaxMtime: 100, editCount: 0, editMaxMtime: 0 },
    };
    const cached: DirMetas = {
      '/ws1': { chatCount: 2, chatMaxMtime: 150, editCount: 1, editMaxMtime: 100 },
      '/ws2': { chatCount: 1, chatMaxMtime: 100, editCount: 0, editMaxMtime: 0 },
    };

    const { stale, removed } = findStaleDirs(current, cached);
    expect(stale.has('/ws1')).toBe(true);
    expect(stale.has('/ws2')).toBe(false);
    expect(removed.size).toBe(0);
  });

  it('detects removed dirs', () => {
    const current: DirMetas = { '/ws1': { chatCount: 1, chatMaxMtime: 100, editCount: 0, editMaxMtime: 0 } };
    const cached: DirMetas = {
      '/ws1': { chatCount: 1, chatMaxMtime: 100, editCount: 0, editMaxMtime: 0 },
      '/ws2': { chatCount: 2, chatMaxMtime: 200, editCount: 0, editMaxMtime: 0 },
    };

    const { stale, removed } = findStaleDirs(current, cached);
    expect(stale.size).toBe(0);
    expect(removed.has('/ws2')).toBe(true);
  });

  it('marks new dirs as stale', () => {
    const current: DirMetas = {
      '/ws1': { chatCount: 1, chatMaxMtime: 100, editCount: 0, editMaxMtime: 0 },
      '/ws-new': { chatCount: 5, chatMaxMtime: 300, editCount: 0, editMaxMtime: 0 },
    };
    const cached: DirMetas = {
      '/ws1': { chatCount: 1, chatMaxMtime: 100, editCount: 0, editMaxMtime: 0 },
    };

    const { stale } = findStaleDirs(current, cached);
    expect(stale.has('/ws-new')).toBe(true);
  });
});

describe('memory cache', () => {
  it('getMemoryCache returns null initially after clearCache', () => {
    clearCache();
    expect(getMemoryCache()).toBeNull();
  });

  it('setMemoryCache stores data retrievable by getMemoryCache', () => {
    clearCache();
    const result: ParseResult = {
      workspaces: new Map([['ws1', { id: 'ws1', name: 'test', path: '/tmp' }]]),
      sessions: [],
      editLocIndex: new Map(),
      sessionSourceIndex: new Map(),
    };
    const dirMetas: DirMetas = {};
    setMemoryCache(result, dirMetas);
    const cached = getMemoryCache();
    expect(cached).not.toBeNull();
    expect(cached!.result.workspaces.get('ws1')?.name).toBe('test');
    clearCache();
  });
});

describe('sidebar stats', () => {
  it('saveSidebarStats and loadSidebarStats round-trip', () => {
    const stats = { harnesses: ['Local Agent', 'Xcode'], savedAt: Date.now() };
    saveSidebarStats(stats);
    const loaded = loadSidebarStats();
    expect(loaded).not.toBeNull();
    expect(loaded!.harnesses).toContain('Local Agent');
    expect(loaded!.savedAt).toBe(stats.savedAt);
  });
});