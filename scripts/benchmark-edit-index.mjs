/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Run `npm run build && node scripts/benchmark-edit-index.mjs`. Each sample starts the production
// parse worker with the same synthetic format-on-save history and an empty, isolated cache.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'coach-edit-index-'));
const logs = join(root, 'workspaceStorage');
const worker = resolve(process.argv[2] ?? 'dist/parse-worker.js');
const files = 4;
const lines = 32_768;
const uri = i => `file:///project/data-${i}.json`;

function writeHistory() {
  const ws = join(logs, 'project');
  const chat = join(ws, 'chatSessions');
  mkdirSync(chat, { recursive: true });
  writeFileSync(join(chat, 'format.json'), JSON.stringify({
    sessionId: 'format', requests: [{ requestId: 'r', timestamp: 1, message: { text: 'Format the data files.' } }],
  }));
  const state = join(ws, 'chatEditingSessions', 'format');
  mkdirSync(state, { recursive: true });
  const content = Array.from({ length: lines }, (_, i) => `{"id":${i},"label":"A row in the exported data file","enabled":true},\n`).join('');
  const edits = Array.from({ length: lines }, (_, i) => ({
    range: { startLineNumber: i + 1, startColumn: 1, endLineNumber: i + 1, endColumn: 1 }, text: '  ',
  }));
  writeFileSync(join(state, 'state.json'), JSON.stringify({ timeline: {
    fileBaselines: Array.from({ length: files }, (_, i) => [uri(i), { uri: { external: uri(i) }, requestId: 'r', content }]),
    operations: Array.from({ length: files }, (_, i) => ({ type: 'textEdit', requestId: 'r', uri: { external: uri(i) }, edits })),
  } }));
}

async function sample(i) {
  const home = join(root, `home-${i}`);
  mkdirSync(home);
  const started = performance.now();
  const child = fork(worker, [], {
    execArgv: ['--max-old-space-size=4096', '--expose-gc'],
    timeout: 600_000,
    env: { ...process.env, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
      XDG_DATA_HOME: home, XDG_CONFIG_HOME: home, COPILOT_HOME: home, GH_CONFIG_DIR: home },
  });
  const closed = new Promise(resolve => child.once('close', resolve));
  try {
    const entries = [];
    let indexingStarted;
    const done = await new Promise((ok, fail) => {
      child.once('error', fail);
      child.once('exit', (code, signal) => fail(new Error(`Worker exited before done: ${signal ?? code}`)));
      child.on('message', msg => {
        if (msg.type === 'error') fail(new Error(msg.message));
        if (msg.type === 'progress') indexingStarted ??= performance.now();
        if (msg.type === 'chunk') {
          entries.push(...msg.payload.editLocEntries);
          child.send({ type: 'ack', seq: msg.seq });
        }
        if (msg.type === 'done') ok(msg.payload);
      });
      child.send({ logsDirs: [logs] });
    });
    const finished = performance.now();
    assert.ok(indexingStarted !== undefined);
    assert.deepEqual(done.parseWarningCounts, { skippedFiles: 0, skippedLines: 0 });
    assert.deepEqual(entries, [['r', Array.from({ length: files }, (_, n) => [uri(n), { added: lines, removed: lines }])]]);
    return { total: finished - started, indexing: finished - indexingStarted };
  } finally {
    child.kill();
    await closed;
  }
}

try {
  writeHistory();
  const times = [];
  for (let i = 0; i < 3; i++) times.push(await sample(i));
  console.log(`Cold index: ${files} files, ${lines} edits/file`);
  for (const [label, key] of [['Worker start to result', 'total'], ['First progress to result', 'indexing']]) {
    const values = times.map(t => t[key]);
    console.log(`${label}: ${values.map(Math.round).join(', ')} ms; median: ${Math.round(values.sort((a, b) => a - b)[1])} ms`);
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
