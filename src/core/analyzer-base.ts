/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/* Base class for analyzer modules -- provides shared filtering logic */

import { Session, SessionRequest, DateFilter, TurnBasis } from './types';
import { EditLocIndex } from './edit-loc-diff';
import { toDateStr } from './helpers';
import { splitHumanTurns } from './human-turns';
import type { FileLabelInput } from './display-path';

/** Session ID → workspace folder, for sessions whose folder only the parse result's source index holds (editor
 *  chats keep it there, not on the session). */
export type WorkspaceRoots = ReadonlyMap<string, string>;

/** The workspace folder of each session a parse result's source index names one for. */
export function workspaceRootsOf(sources: ReadonlyMap<string, { workspaceRootPath?: string }>): Map<string, string> {
  const roots = new Map<string, string>();
  for (const [sessionId, source] of sources) if (source.workspaceRootPath) roots.set(sessionId, source.workspaceRootPath);
  return roots;
}

/** Total LoC for a request: exact edit lines when available, otherwise code-block lines. */
export function getRequestLoc(request: SessionRequest, editLocIndex: EditLocIndex): number {
  const fileEdits = editLocIndex.get(request.requestId);
  if (!fileEdits) return request.aiCode.reduce((sum, block) => sum + block.loc, 0);
  let editLoc = 0;
  for (const value of fileEdits.values()) editLoc += value.added;
  return editLoc;
}

export class AnalyzerBase {
  protected readonly sessions: Session[];
  protected readonly editLocIndex: EditLocIndex;
  protected readonly requestSessionMap: Map<SessionRequest, Session>;
  protected readonly workspaceRoots: WorkspaceRoots;

  constructor(sessions: Session[], editLocIndex: EditLocIndex, sharedMap?: Map<SessionRequest, Session>, workspaceRoots: WorkspaceRoots = new Map()) {
    this.sessions = sessions;
    this.editLocIndex = editLocIndex;
    this.workspaceRoots = workspaceRoots;
    if (sharedMap) {
      this.requestSessionMap = sharedMap;
    } else {
      this.requestSessionMap = AnalyzerBase.buildRequestSessionMap(sessions);
    }
  }

  static buildRequestSessionMap(sessions: Session[]): Map<SessionRequest, Session> {
    const map = new Map<SessionRequest, Session>();
    for (const s of sessions) {
      for (const r of s.requests) {
        map.set(r, s);
      }
    }
    return map;
  }

  /** For each of `reqs`, the files `files` lists, with the session's workspace folder and name, for `rankFiles`. */
  protected *fileOccurrences(reqs: Iterable<SessionRequest>, files: (r: SessionRequest) => readonly string[]): Generator<FileLabelInput[]> {
    for (const r of reqs) {
      const session = this.requestSessionMap.get(r);
      const root = session ? session.workspaceRootPath ?? this.workspaceRoots.get(session.sessionId) : undefined;
      yield files(r).map(file => ({ file, root, workspace: session?.workspaceName }));
    }
  }

  protected matchesWorkspaceFilter(session: Session, workspaceId?: string): boolean {
    if (!workspaceId) return true;
    return session.workspaceId === workspaceId || session.workspaceName === workspaceId;
  }

  /** True when the request has a timestamp inside the filter's date range. */
  protected requestInRange(r: SessionRequest, f?: DateFilter): boolean {
    if (r.timestamp == null || r.timestamp <= 0) return false;
    if (f?.fromDate && toDateStr(r.timestamp) < f.fromDate) return false;
    if (f?.toDate && toDateStr(r.timestamp) > f.toDate) return false;
    return true;
  }

  protected filter(f?: DateFilter): SessionRequest[] {
    const reqs: SessionRequest[] = [];
    for (const s of this.sessions) {
      if (!this.matchesWorkspaceFilter(s, f?.workspaceId)) continue;
      if (f?.harness && s.harness !== f.harness) continue;
      for (const r of s.requests) {
        if (this.requestInRange(r, f)) reqs.push(r);
      }
    }
    return reqs;
  }

  protected requestLoc(r: SessionRequest): number {
    return getRequestLoc(r, this.editLocIndex);
  }

  /** Requests in range that the user typed, and how many other turns were left out. */
  protected humanFilter(f?: DateFilter): { reqs: SessionRequest[]; basis: TurnBasis } {
    const { human, basis } = splitHumanTurns(this.filter(f));
    return { reqs: human, basis };
  }

  protected filteredSessions(f?: DateFilter): Session[] {
    return this.sessions.filter(s => {
      if (!this.matchesWorkspaceFilter(s, f?.workspaceId)) return false;
      if (f?.harness && s.harness !== f.harness) return false;
      const ts = s.lastMessageDate || s.creationDate;
      if (ts == null || ts <= 0) return false;
      const d = toDateStr(ts);
      if (f?.fromDate && d < f.fromDate) return false;
      if (f?.toDate && d > f.toDate) return false;
      return true;
    });
  }

  /** Sessions with at least one request in the date range, matching `filter`. Unlike `filteredSessions`
   *  (keyed on last activity), this keeps sessions that span the range boundary. */
  protected sessionsWithRequestsInRange(f?: DateFilter): Session[] {
    return this.sessions.filter(s =>
      this.matchesWorkspaceFilter(s, f?.workspaceId)
      && (!f?.harness || s.harness === f.harness)
      && s.requests.some(r => this.requestInRange(r, f)));
  }

  /** Ensure the day-key array includes fromDate so fillDayRange starts
   *  from the filter boundary, keeping all charts aligned on the same x-axis. */
  protected anchorFromDate(keys: string[], f?: DateFilter): string[] {
    if (!f?.fromDate || f.fromDate <= '0001-01-01') return keys;
    const sorted = keys.length > 0 ? [...keys].sort() : [];
    if (sorted.length === 0 || f.fromDate < sorted[0]) {
      return [f.fromDate, ...keys];
    }
    return keys;
  }
}
