/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/* OpenCode V1 database reader: `session` / `message` / `part` tables with JSON `data` columns. */

import type { Session } from './types';
import type { EditLocIndex } from './edit-loc-diff';
import { buildOpenCodeSession, type OcMessage, type OcPart, type OcSession } from './parser-opencode-shared';
import {
  decodeOpenCodeMessage,
  decodeOpenCodePart,
  queryOpenCodeDatabase,
  type OcDbDataRow,
  type OcDbSessionRow,
  type SqliteDatabase,
} from './parser-opencode-sqlite';

export function readOpenCodeV1Database(database: SqliteDatabase, editLocIndex: EditLocIndex | undefined,
  sessionId: string | undefined, excludeV2: boolean): Session[] {
  const parameters = sessionId === undefined ? [] : [sessionId];
  const sessionFilter = sessionId === undefined ? '' : ' WHERE id = ?';
  const dataFilter = sessionId === undefined ? '' : ' WHERE session_id = ?';
  // Older databases have no `session.parent_id`; selecting it there would fail the whole query.
  const parentColumn = queryOpenCodeDatabase<{ name?: unknown }>(database, 'PRAGMA table_info(session)')
    .some(column => column.name === 'parent_id') ? 'parent_id AS parentID, ' : '';
  // Sessions V2 parsed are read from V2; the anti-join keeps only V1-only rows without
  // binding every V2 id as a parameter. Skipped when the V2 read parsed no session at all.
  const sessionAnti = excludeV2
    ? `${sessionFilter ? ' AND' : ' WHERE'} NOT EXISTS (SELECT 1 FROM session_v2 v2 WHERE v2.id = session.id)` : '';
  const dataAnti = excludeV2
    ? `${dataFilter ? ' AND' : ' WHERE'} NOT EXISTS (SELECT 1 FROM session_v2 v2 WHERE v2.id = message.session_id)` : '';
  const partAnti = excludeV2
    ? `${dataFilter ? ' AND' : ' WHERE'} NOT EXISTS (SELECT 1 FROM session_v2 v2 WHERE v2.id = part.session_id)` : '';
  const rawSessions = queryOpenCodeDatabase<OcDbSessionRow>(database,
    `SELECT id, project_id AS projectID, ${parentColumn}directory, title, slug, `
      + `time_created AS created, time_updated AS updated FROM session${sessionFilter}${sessionAnti} ORDER BY time_created`, ...parameters);
  if (rawSessions.length === 0) return [];
  const messageRows = queryOpenCodeDatabase<OcDbDataRow>(database,
    'SELECT id, session_id AS sessionID, time_created AS created, '
      + `time_updated AS completed, data FROM message${dataFilter}${dataAnti} ORDER BY session_id, time_created, id`, ...parameters);
  const partRows = queryOpenCodeDatabase<OcDbDataRow>(database,
    'SELECT id, session_id AS sessionID, message_id AS messageID, '
      + `time_created AS created, time_updated AS completed, data FROM part${dataFilter}${partAnti} `
      + 'ORDER BY session_id, time_created, id', ...parameters);
  const messagesBySession = new Map<string, OcMessage[]>();
  for (const message of messageRows.map(decodeOpenCodeMessage)) {
    if (!message) continue;
    const messages = messagesBySession.get(message.sessionID) ?? [];
    messages.push(message);
    messagesBySession.set(message.sessionID, messages);
  }
  const partsBySession = new Map<string, Map<string, OcPart[]>>();
  for (const part of partRows.map(decodeOpenCodePart)) {
    if (!part) continue;
    let partsByMessage = partsBySession.get(part.sessionID);
    if (!partsByMessage) {
      partsByMessage = new Map();
      partsBySession.set(part.sessionID, partsByMessage);
    }
    const parts = partsByMessage.get(part.messageID) ?? [];
    parts.push(part);
    partsByMessage.set(part.messageID, parts);
  }

  const sessions: Session[] = [];
  for (const row of rawSessions) {
    if (!/^[\w-]+$/.test(row.id)) continue;
    const rawSession: OcSession = {
      id: row.id,
      projectID: row.projectID,
      parentID: row.parentID ?? undefined,
      directory: row.directory,
      title: row.title,
      slug: row.slug,
      time: { created: row.created, updated: row.updated },
    };
    const session = buildOpenCodeSession(
      rawSession,
      messagesBySession.get(row.id) ?? [],
      partsBySession.get(row.id) ?? new Map<string, OcPart[]>(),
      editLocIndex,
    );
    if (session) sessions.push(session);
  }
  return sessions;
}
