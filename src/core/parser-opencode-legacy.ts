/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/* OpenCode legacy JSON-storage reader:
 *   storage/session/global/<session-id>.json   -- session metadata
 *   storage/message/<session-id>/<msg-id>.json -- message metadata
 *   storage/part/<msg-id>/<part-id>.json       -- content parts (text, tool, step-start/finish)
 */

import * as fs from 'fs';
import * as path from 'path';
import type { Session } from './types';
import type { EditLocIndex } from './edit-loc-diff';
import { assertTrustedPath } from './parser-shared';
import { buildOpenCodeSession, type OcMessage, type OcPart, type OcSession } from './parser-opencode-shared';

export function readJsonSafe<T>(filePath: string): T | null {
  try {
    assertTrustedPath(filePath);
    return JSON.parse(fs.readFileSync(filePath, 'utf-8')) as T;
  } catch {
    return null;
  }
}

export function readAllJsonInDir<T>(dir: string): T[] {
  const results: T[] = [];
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const e of entries) {
      if (!e.isFile() || !e.name.endsWith('.json')) continue;
      const data = readJsonSafe<T>(path.join(dir, e.name));
      if (data) results.push(data);
    }
  } catch {
    /* skip unreadable dirs */
  }
  return results;
}

function indexPartsByMessage(rawMessages: OcMessage[], storageDir: string): Map<string, OcPart[]> {
  const partsByMsg = new Map<string, OcPart[]>();
  for (const msg of rawMessages) {
    const partDir = path.join(storageDir, 'part', msg.id);
    const parts = readAllJsonInDir<OcPart>(partDir);
    if (parts.length > 0) partsByMsg.set(msg.id, parts);
  }
  return partsByMsg;
}

export function parseLegacyOpenCodeSessions(storageDir: string, editLocIndex?: EditLocIndex, sessionId?: string): Session[] {
  const sessions: Session[] = [];
  const sessionDir = path.join(storageDir, 'session', 'global');
  const selected = sessionId === undefined ? null : readJsonSafe<OcSession>(path.join(sessionDir, `${sessionId}.json`));
  const rawSessions = sessionId === undefined ? readAllJsonInDir<OcSession>(sessionDir)
    : selected?.id === sessionId ? [selected] : [];

  for (const rawSession of rawSessions) {
    const rawMessages = readAllJsonInDir<OcMessage>(path.join(storageDir, 'message', rawSession.id));
    const partsByMsg = indexPartsByMessage(rawMessages, storageDir);
    const session = buildOpenCodeSession(rawSession, rawMessages, partsByMsg, editLocIndex);
    if (session) sessions.push(session);
  }

  return sessions;
}
