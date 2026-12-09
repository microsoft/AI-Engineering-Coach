/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/* Shared `node:sqlite` plumbing and JSON `data`-column row decoding for the OpenCode
 * V1 and V2 database readers. */

import { warnCore } from './log';
import type { OcMessage, OcPart } from './parser-opencode-shared';

/** The subset of `node:sqlite` this parser uses, so the module stays optional at build time. */
export interface SqliteDatabase {
  prepare(sql: string): {
    all(...parameters: string[]): unknown[];
    iterate(...parameters: string[]): Iterable<unknown>;
  };
  close(): void;
}

export interface SqliteModule {
  DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => SqliteDatabase;
}

let sqliteModule: SqliteModule | null | undefined;

/**
 * `node:sqlite` only exists on Node >= 22.5 (unflagged from 22.13) and is absent from some
 * Electron builds. It is loaded lazily so an unavailable module degrades to "no OpenCode
 * database support" instead of throwing while the parser bundle is being loaded, which would
 * take down every harness.
 */
export function loadSqlite(): SqliteModule | null {
  if (sqliteModule !== undefined) return sqliteModule;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    sqliteModule = require('node:sqlite') as SqliteModule;
  } catch (e) {
    sqliteModule = null;
    warnCore('parser-opencode', 'node:sqlite unavailable; skipping OpenCode database sources', e);
  }
  return sqliteModule;
}

export function queryOpenCodeDatabase<T>(database: SqliteDatabase, sql: string, ...parameters: string[]): T[] {
  try {
    return database.prepare(sql).all(...parameters) as T[];
  } catch (error) {
    warnCore('parser-opencode', 'Could not query OpenCode database', error);
    return [];
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface OcDbSessionRow {
  id: string;
  projectID?: string;
  parentID?: string | null;
  directory?: string;
  title?: string;
  slug?: string;
  created?: number;
  updated?: number;
}

export interface OcDbDataRow {
  id: string;
  sessionID: string;
  messageID?: string;
  created?: number;
  completed?: number;
  data: string;
  type?: string;
  seq?: number;
}

export function decodeOpenCodeMessage(row: OcDbDataRow): OcMessage | null {
  try {
    const data: unknown = JSON.parse(row.data);
    if (!isRecord(data)) return null;
    const time = isRecord(data.time) ? data.time : {};
    const model = isRecord(data.model) ? data.model : {};
    return {
      ...data,
      id: row.id,
      sessionID: row.sessionID,
      role: row.type ?? (typeof data.role === 'string' ? data.role : ''),
      seq: row.seq,
      modelID: typeof model.id === 'string' ? model.id : data.modelID,
      variant: typeof model.variant === 'string' ? model.variant : data.variant,
      time: {
        created: typeof time.created === 'number' ? time.created : row.created,
        completed: typeof time.completed === 'number' ? time.completed : row.completed,
      },
    } as OcMessage;
  } catch {
    return null;
  }
}

export function decodeOpenCodePart(row: OcDbDataRow): OcPart | null {
  try {
    const data: unknown = JSON.parse(row.data);
    if (!isRecord(data)) return null;
    return {
      ...data,
      id: row.id,
      sessionID: row.sessionID,
      messageID: row.messageID || '',
      type: typeof data.type === 'string' ? data.type : '',
    } as OcPart;
  } catch {
    return null;
  }
}
