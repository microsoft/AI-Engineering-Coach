/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/* OpenCode V2 database reader: `session_v2` / `session_message` tables with inline content, plus
 * the `session_part` table OpenCode 2 writes assistant content into since 2026-11-24. */

import type { Session } from './types';
import type { EditLocIndex } from './edit-loc-diff';
import { warnCore } from './log';
import { buildOpenCodeSession, type OcMessage, type OcPart } from './parser-opencode-shared';
import {
  decodeOpenCodeMessage,
  isRecord,
  queryOpenCodeDatabase,
  type OcDbDataRow,
  type OcDbSessionRow,
  type SqliteDatabase,
} from './parser-opencode-sqlite';

/** A message's content blocks: user text and image files, or the assistant's content array. */
function openCodeV2Blocks(message: OcMessage): unknown[] {
  return message.role === 'user'
    ? [{ type: 'text', text: message.text }, ...(Array.isArray(message.files)
      ? message.files.filter(isRecord).map(file => ({ ...file, type: 'file' })) : [])]
    : message.role === 'assistant' && Array.isArray(message.content) ? message.content : [];
}

function openCodeBlocksToParts(message: OcMessage, blocks: unknown[]): OcPart[] {
  return blocks.filter(isRecord).map((value, index) => {
    const state = isRecord(value.state) ? value.state : {};
    const source = isRecord(value.source) ? value.source : {};
    const metadata = isRecord(state.metadata) ? state.metadata : {};
    const files: unknown[] = Array.isArray(metadata.files) ? metadata.files : [];
    const fileDiffs = [metadata.filediff, ...files]
      .filter(isRecord).map(diff => ({
        file: typeof diff.file === 'string' ? diff.file : undefined,
        additions: typeof diff.additions === 'number' ? diff.additions : undefined,
        deletions: typeof diff.deletions === 'number' ? diff.deletions : undefined,
      }));
    return {
      id: `${message.id}:${index}`, sessionID: message.sessionID, messageID: message.id,
      type: typeof value.type === 'string' ? value.type : '',
      text: value.type === 'text' && typeof value.text === 'string' ? value.text : undefined,
      tool: typeof value.name === 'string' ? value.name : undefined,
      mime: typeof value.mime === 'string' ? value.mime : undefined,
      data: value.data,
      fileDiffs,
      url: typeof source.uri === 'string' ? source.uri : undefined,
      // Tool output can be very large and is not needed for analytics.
      state: { status: typeof state.status === 'string' ? state.status : undefined,
        input: isRecord(state.input) ? state.input : {} },
    };
  });
}

export function openCodeV2Parts(message: OcMessage): OcPart[] {
  return openCodeBlocksToParts(message, openCodeV2Blocks(message));
}

/**
 * From 2026-11-24 on, OpenCode 2 writes assistant message content into the `session_part` table:
 * one row per content block, ordered by a per-message `ordinal`, with the block object in `data`.
 * The two layouts never overlap — a message's content is stored in exactly one location — so the
 * inline and part blocks union safely.
 */
function openCodeV2SessionParts(database: SqliteDatabase, sessionId: string): Map<string, unknown[]> {
  const byMessage = new Map<string, unknown[]>();
  try {
    // Stream the session's part rows in ordinal order; each row is a single content block.
    const partRows = database.prepare('SELECT message_id, data FROM session_part WHERE session_id = ? ORDER BY ordinal')
      .iterate(sessionId);
    for (const row of partRows) {
      if (!isRecord(row) || typeof row.message_id !== 'string' || typeof row.data !== 'string') continue;
      try {
        const block: unknown = JSON.parse(row.data);
        if (!isRecord(block)) continue;
        const blocks = byMessage.get(row.message_id) ?? [];
        blocks.push(block);
        byMessage.set(row.message_id, blocks);
      } catch {
        // A malformed part row is skipped; it must not sink the whole session read.
      }
    }
  } catch (error) {
    warnCore('parser-opencode', 'Could not read OpenCode V2 parts', error);
  }
  return byMessage;
}

export function readOpenCodeV2Database(database: SqliteDatabase, editLocIndex?: EditLocIndex, sessionId?: string): Session[] {
  const parameters = sessionId === undefined ? [] : [sessionId];
  const filter = sessionId === undefined ? '' : ' WHERE id = ?';
  // Older databases have no `session_v2.parent_id` or `path`; selecting them there would fail the whole query.
  const sessionColumns = queryOpenCodeDatabase<{ name?: unknown }>(database, 'PRAGMA table_info(session_v2)');
  const parentColumn = sessionColumns.some(column => column.name === 'parent_id') ? 'parent_id AS parentID, ' : '';
  const directoryColumn = sessionColumns.some(column => column.name === 'path')
    ? `coalesce(nullif(directory, ''), path) AS directory`
    : 'directory';
  const rows = queryOpenCodeDatabase<OcDbSessionRow>(database,
    `SELECT id, project_id AS projectID, ${parentColumn}${directoryColumn}, title, slug, `
    + `time_created AS created, time_updated AS updated FROM session_v2${filter} ORDER BY time_created`, ...parameters);
  const sessions: Session[] = [];
  for (const row of rows) {
    if (!/^[\w-]+$/.test(row.id)) continue;
    const messages: OcMessage[] = [];
    const partsByMsg = new Map<string, OcPart[]>();
    try {
      // A message's content lives in exactly one of the two layouts, so the inline and part
      // blocks union; per-message ordinals keep the parts in their written order.
      const partBlocks = openCodeV2SessionParts(database, row.id);
      // Stream one session at a time; retaining every tool output can exhaust the worker heap.
      const messageRows = database.prepare('SELECT id, session_id AS sessionID, type, seq, '
        + "time_created AS created, data FROM session_message WHERE session_id = ? AND type IN ('user', 'assistant') ORDER BY seq, id").iterate(row.id);
      for (const messageRow of messageRows) {
        const message = decodeOpenCodeMessage(messageRow as OcDbDataRow);
        if (!message || (message.role !== 'user' && message.role !== 'assistant')) continue;
        partsByMsg.set(message.id, openCodeBlocksToParts(message,
          [...openCodeV2Blocks(message), ...(partBlocks.get(message.id) ?? [])]));
        message.content = undefined;
        message.files = undefined;
        messages.push(message);
      }
    } catch (error) {
      warnCore('parser-opencode', 'Could not read OpenCode V2 messages', error);
      continue;
    }
    const session = buildOpenCodeSession({ ...row, parentID: row.parentID ?? undefined, time: { created: row.created, updated: row.updated } }, messages, partsByMsg, editLocIndex, { errorBreak: true });
    if (session) sessions.push(session);
  }
  return sessions;
}
