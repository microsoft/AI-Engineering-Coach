/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/* External harness collection registry for parser orchestration. */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Workspace, Session } from './types';
import { displayFolderName, hideAccountName, shortenHomePath } from './display-path';
import { findClaudeDirs, parseClaudeSessions, parseClaudeSessionsAsync } from './parser-claude';
import { findCodexDirs, parseCodexSessions } from './parser-codex';
import { findOpenCodeDirs, parseOpenCodeSessions } from './parser-opencode';
import { EditLocIndex } from './edit-loc-diff';
import type { SessionSource } from './cache';
import { setIfAbsent } from './parse-journal';

type WorkspaceMap = Map<string, Workspace>;

interface HarnessCollectionContext {
  workspaces: WorkspaceMap;
  sessions: Session[];
  editLocIndex: EditLocIndex;
  sessionSourceIndex?: Map<string, SessionSource>;
}

/** External harness names, in the order the parse collects them. A literal list, so that
 *  bundles which do not parse external harnesses can drop the collectors. */
export const EXTERNAL_HARNESS_NAMES = ['Claude Code', 'Codex CLI', 'OpenCode'] as const;
export type ExternalHarnessName = typeof EXTERNAL_HARNESS_NAMES[number];

interface ExternalHarnessCollector {
  collectSync(ctx: HarnessCollectionContext): void;
  collectAsync?(ctx: HarnessCollectionContext, reportDetail?: (detail: string) => void): Promise<void>;
}

function addSession(workspaces: WorkspaceMap, sessions: Session[], session: Session, rootPath: string): void {
  sessions.push(session);
  if (!workspaces.has(session.workspaceId)) {
    const sessionRootPath = session.workspaceRootPath && fs.existsSync(session.workspaceRootPath) ? session.workspaceRootPath : rootPath;
    setIfAbsent(workspaces, session.workspaceId, { id: session.workspaceId, name: session.workspaceName, path: sessionRootPath });
  }
}

const EXTERNAL_HARNESSES: Record<ExternalHarnessName, ExternalHarnessCollector> = {
  'Claude Code': {
    collectSync(ctx) {
      for (const claudeDir of findClaudeDirs()) {
        for (const { sessions } of parseClaudeSessions(claudeDir, ctx.editLocIndex, ctx.sessionSourceIndex)) {
          for (const session of sessions) addSession(ctx.workspaces, ctx.sessions, session, claudeDir);
        }
      }
    },
    async collectAsync(ctx, reportDetail) {
      for (const claudeDir of findClaudeDirs()) {
        const results = await parseClaudeSessionsAsync(claudeDir, (idx, total, name, rootPath) => {
          // Shown on the loading screen: a project opened in the home folder reads "~", not the
          // home folder's name (usually the user name).
          const home = os.homedir();
          const shown = hideAccountName(rootPath ? displayFolderName(shortenHomePath(rootPath, home)) : name, path.basename(home));
          reportDetail?.(`${idx}/${total}: ${shown}`);
        }, ctx.editLocIndex, ctx.sessionSourceIndex);
        for (const { sessions } of results) {
          for (const session of sessions) addSession(ctx.workspaces, ctx.sessions, session, claudeDir);
        }
      }
    },
  },
  'Codex CLI': {
    collectSync(ctx) {
      for (const codexDir of findCodexDirs()) {
        for (const session of parseCodexSessions(codexDir, ctx.editLocIndex, ctx.sessionSourceIndex)) addSession(ctx.workspaces, ctx.sessions, session, codexDir);
      }
    },
  },
  'OpenCode': {
    collectSync(ctx) {
      for (const ocDir of findOpenCodeDirs()) {
        for (const session of parseOpenCodeSessions(ocDir, ctx.editLocIndex, ctx.sessionSourceIndex)) addSession(ctx.workspaces, ctx.sessions, session, ocDir);
      }
    },
  },
};

/** Collects one external harness the same way `collectExternalHarnessesAsync` does. */
export async function collectExternalHarness(name: ExternalHarnessName, ctx: HarnessCollectionContext): Promise<void> {
  const harness = EXTERNAL_HARNESSES[name];
  if (harness.collectAsync) await harness.collectAsync(ctx);
  else harness.collectSync(ctx);
}

export interface ExternalHarnessProgressHandlers {
  onHarnessStart?: (name: string, index: number, total: number, sessionCount: number) => void;
  onHarnessDetail?: (name: string, detail: string, sessionCount: number) => void;
  onHarnessError?: (name: string, error: unknown) => void;
  yieldToLoop?: () => Promise<void>;
}

/** Returns true if any external-harness (Claude Code, Codex, OpenCode) session
 *  source exists on disk. The dashboard uses this so it does not abort when the
 *  only available logs come from a non-VS Code harness — e.g. a headless
 *  Remote-SSH host that has Claude Code sessions under `~/.claude/projects` but
 *  no VS Code workspace storage or Copilot directories. */
export function hasExternalHarnessSources(): boolean {
  // Without a home directory the find* helpers would join against an empty
  // string and probe relative paths (e.g. `.claude/projects`) under the current
  // working directory, which could report false positives. Bail out instead.
  if (!process.env.HOME && !process.env.USERPROFILE) return false;
  return findClaudeDirs().length > 0 || findCodexDirs().length > 0 || findOpenCodeDirs().length > 0;
}

export function collectExternalHarnessesSync(
  workspaces: WorkspaceMap,
  sessions: Session[],
  editLocIndex: EditLocIndex,
  sessionSourceIndex?: Map<string, SessionSource>,
): void {
  clearExternalSources(sessionSourceIndex);
  const ctx: HarnessCollectionContext = { workspaces, sessions, editLocIndex, sessionSourceIndex };
  for (const name of EXTERNAL_HARNESS_NAMES) {
    EXTERNAL_HARNESSES[name].collectSync(ctx);
  }
}

/** Harness values set on sessions by external harness collectors.
 *  The cache reconciliation in parser.ts uses this set to identify and
 *  refresh cached external-harness sessions, so every value the collectors
 *  can produce must be listed here. */
export const EXTERNAL_HARNESS_SET = new Set<string>([
  'Claude',
  'Codex',
  'OpenCode',
]);

export function clearExternalSources(index?: Map<string, SessionSource>): void {
  if (!index) return;
  for (const [id, source] of index) {
    if (EXTERNAL_HARNESS_SET.has(source.harness)) index.delete(id);
  }
}

export async function collectExternalHarnessesAsync(
  workspaces: WorkspaceMap,
  sessions: Session[],
  editLocIndex: EditLocIndex,
  handlers: ExternalHarnessProgressHandlers = {},
  sessionSourceIndex?: Map<string, SessionSource>,
): Promise<void> {
  clearExternalSources(sessionSourceIndex);
  const ctx: HarnessCollectionContext = { workspaces, sessions, editLocIndex, sessionSourceIndex };
  const total = EXTERNAL_HARNESS_NAMES.length;

  for (let index = 0; index < total; index++) {
    const name = EXTERNAL_HARNESS_NAMES[index];
    const harness = EXTERNAL_HARNESSES[name];
    handlers.onHarnessStart?.(name, index, total, sessions.length);
    if (handlers.yieldToLoop) await handlers.yieldToLoop();

    try {
      if (harness.collectAsync) {
        await harness.collectAsync(ctx, (detail) => handlers.onHarnessDetail?.(name, detail, sessions.length));
      } else {
        harness.collectSync(ctx);
      }
    } catch (error) {
      handlers.onHarnessError?.(name, error);
    }

    if (handlers.yieldToLoop) await handlers.yieldToLoop();
  }
}
