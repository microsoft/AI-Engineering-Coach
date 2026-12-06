/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/* OpenCode session parser
 *
 * V1 JSON layout (macOS):
 *   ~/.local/share/opencode/storage/session/global/<session-id>.json   -- session metadata
 *   ~/.local/share/opencode/storage/message/<session-id>/<msg-id>.json -- message metadata
 *   ~/.local/share/opencode/storage/part/<msg-id>/<part-id>.json       -- content parts (text, tool, step-start/finish)
 * SQLite: opencode.db (and channel-specific databases) stores V1 session/message/part
 * tables or V2 session_v2/session_message tables with inline content. Both can coexist.
 *
 * Sessions have: id, slug, version, projectID, directory, title, time.created/updated
 * Messages have: id, sessionID, role (user|assistant), time, agent, model {providerID, modelID}, tokens, cost
 * Parts have: id, sessionID, messageID, type (text|tool|step-start|step-finish), text, tool, callID, state, tokens, cost
 *
 * The row types and the session-building pipeline live in parser-opencode-shared.ts, so the
 * readers below import from it instead of from this orchestrator (which keeps the module graph acyclic).
 */

import * as fs from 'fs';
import * as path from 'path';
import { Session } from './types';
import { assertTrustedPath } from './parser-shared';
import { EditLocIndex } from './edit-loc-diff';
import { warnCore } from './log';
import type { SessionSource } from './cache';
import { imageReferencesFromContent, type ImageReference } from './image-data';
import {
  decodeOpenCodeMessage,
  isRecord,
  loadSqlite,
  queryOpenCodeDatabase,
  type OcDbDataRow,
  type SqliteDatabase,
} from './parser-opencode-sqlite';
import { readOpenCodeV1Database } from './parser-opencode-v1';
import { openCodeV2Parts, readOpenCodeV2Database } from './parser-opencode-v2';
import { parseLegacyOpenCodeSessions, readAllJsonInDir, readJsonSafe } from './parser-opencode-legacy';
import type { OcMessage, OcPart } from './parser-opencode-shared';

export function findOpenCodeDirs(): string[] {
  const home = process.env.HOME || process.env.USERPROFILE || '';
  const bases = new Set<string>();
  if (process.env.XDG_DATA_HOME) bases.add(path.join(process.env.XDG_DATA_HOME, 'opencode'));
  if (home) {
    bases.add(path.join(home, '.local', 'share', 'opencode'));
    bases.add(path.join(home, 'Library', 'Application Support', 'opencode'));
  }
  if (process.env.LOCALAPPDATA) bases.add(path.join(process.env.LOCALAPPDATA, 'opencode'));

  const sources: string[] = [];
  for (const base of bases) {
    let databases: string[] = [];
    try {
      databases = fs.readdirSync(base, { withFileTypes: true })
        .filter(entry => entry.isFile() && /^opencode(?:-[A-Za-z0-9._-]+)?\.db$/.test(entry.name))
        .map(entry => path.join(base, entry.name));
    } catch {
      // Missing data roots are expected for users who have not run OpenCode.
    }
    if (databases.length > 0 && loadSqlite()) {
      sources.push(...databases);
      continue;
    }
    const legacy = path.join(base, 'storage');
    if (fs.existsSync(legacy)) sources.push(legacy);
  }
  return sources;
}

function openCodeDatabaseTables(database: SqliteDatabase): Set<string> {
  return new Set(queryOpenCodeDatabase<{ name: string }>(database,
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('session', 'message', 'part', 'session_v2', 'session_message')",
  ).map(row => row.name));
}

function parseOpenCodeDatabase(dbPath: string, editLocIndex?: EditLocIndex, sessionId?: string): Session[] {
  assertTrustedPath(dbPath);
  const sqlite = loadSqlite();
  if (!sqlite) return [];
  let database: SqliteDatabase | undefined;
  try {
    database = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const tables = openCodeDatabaseTables(database);
    const hasV2 = tables.has('session_v2') && tables.has('session_message');
    const sessions = hasV2 ? readOpenCodeV2Database(database, editLocIndex, sessionId) : [];
    if (tables.has('session') && tables.has('message') && tables.has('part')) {
      // With no V2 session parsed there is nothing to exclude, so the V1 read runs unjoined.
      sessions.push(...readOpenCodeV1Database(database, editLocIndex, sessionId, sessions.length > 0));
    }
    return sessions;
  } catch (error) {
    warnCore('parser-opencode', 'Could not read OpenCode database', error);
    return [];
  } finally {
    database?.close();
  }
}

export function loadOpenCodeSession(source: string, sessionId: string): Session | null {
  if (!/^[\w-]+$/.test(sessionId)) {
    warnCore('parser-opencode', 'Invalid OpenCode session ID');
    return null;
  }
  const sessions = source.endsWith('.db')
    ? parseOpenCodeDatabase(source, undefined, sessionId)
    : parseLegacyOpenCodeSessions(source, undefined, sessionId);
  return sessions[0] ?? null;
}

export function parseOpenCodeSessions(source: string, editLocIndex?: EditLocIndex, sessionSourceIndex?: Map<string, SessionSource>): Session[] {
  const sessions = source.endsWith('.db')
    ? parseOpenCodeDatabase(source, editLocIndex)
    : parseLegacyOpenCodeSessions(source, editLocIndex);
  for (const session of sessions) {
    sessionSourceIndex?.set(session.sessionId, {
      kind: source.endsWith('.db') ? 'opencode-db' : 'opencode-storage',
      filePath: source,
      workspaceId: session.workspaceId,
      workspaceName: session.workspaceName,
      workspaceRootPath: session.workspaceRootPath,
      harness: session.harness,
    });
  }
  return sessions;
}

export function readOpenCodeImageReferences(source: string, sessionId: string, requestId: string): ImageReference[] {
  assertTrustedPath(source);
  if (!source.endsWith('.db')) {
    if (![sessionId, requestId].every(id => /^[\w-]+$/.test(id))) {
      warnCore('image-extract', 'Invalid OpenCode session or message ID');
      return [];
    }
    const message = readJsonSafe<OcMessage>(path.join(source, 'message', sessionId, `${requestId}.json`));
    if (message?.role !== 'user' || (message.sessionID !== undefined && message.sessionID !== sessionId)) return [];
    return imageReferencesFromContent(readAllJsonInDir<OcPart>(path.join(source, 'part', requestId)));
  }
  const sqlite = loadSqlite();
  if (!sqlite) return [];
  let database: SqliteDatabase | undefined;
  try {
    database = new sqlite.DatabaseSync(source, { readOnly: true });
    const tables = openCodeDatabaseTables(database);
    if (tables.has('session_v2') && tables.has('session_message')
      && database.prepare('SELECT id FROM session_v2 WHERE id = ?').all(sessionId).length > 0) {
      const rows = queryOpenCodeDatabase<OcDbDataRow>(database,
        "SELECT id, session_id AS sessionID, type, data FROM session_message WHERE session_id = ? AND id = ? AND type = 'user'",
        sessionId, requestId);
      const message = rows[0] && decodeOpenCodeMessage(rows[0]);
      return message ? imageReferencesFromContent(openCodeV2Parts(message)) : [];
    }
    if (!tables.has('message') || !tables.has('part')) return [];
    const rows = database.prepare(
      'SELECT part.data FROM part JOIN message ON message.id = part.message_id AND message.session_id = part.session_id '
      + "WHERE part.session_id = ? AND part.message_id = ? AND json_extract(message.data, '$.role') = 'user' "
      + 'ORDER BY part.time_created, part.id',
    ).all(sessionId, requestId);
    const parts: unknown[] = [];
    for (const row of rows) {
      if (!isRecord(row) || typeof row.data !== 'string') continue;
      try {
        parts.push(JSON.parse(row.data));
      } catch (error) {
        warnCore('image-extract', 'Could not decode an OpenCode image part', error);
      }
    }
    return imageReferencesFromContent(parts);
  } catch (error) {
    warnCore('image-extract', 'Could not read OpenCode image parts', error);
    return [];
  } finally {
    database?.close();
  }
}
