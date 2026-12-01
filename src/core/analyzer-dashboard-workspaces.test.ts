/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as os from 'os';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { Analyzer } from './analyzer';
import { DashboardAnalyzer } from './analyzer-dashboard';
import { createRequest, createSession } from './parser-shared';
import type { Session } from './types';

const now = Date.now();
const home = os.homedir();

/** A session in a folder named `name` with `turns` prompts; `root` is the folder it logged, if any. */
function workspaceSession(opts: { id?: string; name: string; root?: string; harness?: string; turns: number }): Session {
  return createSession({
    sessionId: opts.id ?? `${opts.name}-${opts.root ?? 'none'}`, workspaceId: 'ws', workspaceName: opts.name,
    harness: opts.harness ?? 'GitHub Copilot CLI', workspaceRootPath: opts.root,
    requests: Array.from({ length: opts.turns }, (_, i) => createRequest({ requestId: `r${i}`, timestamp: now - i, messageText: 'go', responseText: 'ok' })),
  });
}

describe('getWorkspaceBreakdown', () => {
  it('keeps same-named folders apart and hovers with ~ paths, never the home folder', () => {
    const result = new DashboardAnalyzer([
      workspaceSession({ name: 'api', root: path.join(home, 'team-a', 'api'), turns: 3 }),
      workspaceSession({ name: 'api', root: path.join(home, 'team-b', 'api'), turns: 2 }),
      workspaceSession({ name: 'web', root: path.join(home, 'web'), turns: 1 }),
      workspaceSession({ name: 'web', turns: 1 }),
    ], new Map()).getWorkspaceBreakdown();
    expect(result.labels).toEqual(['team-a/api', 'team-b/api', 'web']);
    expect(result.values).toEqual([3, 2, 2]);
    expect(result.paths).toEqual([path.join('~', 'team-a', 'api'), path.join('~', 'team-b', 'api'), path.join('~', 'web')]);
    expect(JSON.stringify(result)).not.toContain(path.basename(home));
  });

  it('keeps same-named editor folders apart through the root lookup, also beside a Copilot CLI folder', () => {
    const editorRoots = new Map([['e1', path.join(home, 'team-a', 'api')], ['e2', path.join(home, 'team-b', 'api')]]);
    const result = new DashboardAnalyzer([
      workspaceSession({ id: 'e1', name: 'api', harness: 'Local Agent', turns: 3 }),
      workspaceSession({ id: 'e2', name: 'api', harness: 'Local Agent', turns: 2 }),
      workspaceSession({ id: 'c1', name: 'api', root: path.join(home, 'team-a', 'api'), turns: 1 }),
    ], new Map()).getWorkspaceBreakdown(undefined, s => s.workspaceRootPath ?? editorRoots.get(s.sessionId));
    expect(result.labels).toEqual(['team-a/api', 'team-b/api']);
    expect(result.values).toEqual([4, 2]);
  });

  it('gives the root lookup its own cache entry, whatever was asked first', () => {
    const roots = new Map([['e1', path.join(home, 'team-a', 'api')], ['e2', path.join(home, 'team-b', 'api')]]);
    const analyzer = new Analyzer([
      workspaceSession({ id: 'e1', name: 'api', harness: 'Local Agent', turns: 2 }),
      workspaceSession({ id: 'e2', name: 'api', harness: 'Local Agent', turns: 1 }),
    ], new Map());
    expect(analyzer.getWorkspaceBreakdown().labels).toEqual(['api']);
    expect(analyzer.getWorkspaceBreakdown(undefined, s => roots.get(s.sessionId)).labels).toEqual(['team-a/api', 'team-b/api']);
    expect(analyzer.getWorkspaceBreakdown().labels).toEqual(['api']);
  });
});
