/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/* OpenCode session parser
 *
 * Data layout (macOS, legacy JSON storage):
 *   ~/.local/share/opencode/storage/session/global/<session-id>.json   -- session metadata
 *   ~/.local/share/opencode/storage/message/<session-id>/<msg-id>.json -- message metadata
 *   ~/.local/share/opencode/storage/part/<msg-id>/<part-id>.json       -- content parts (text, tool, step-start/finish)
 *
 * Current OpenCode versions instead store the same data in a SQLite database:
 *   ~/.local/share/opencode/opencode.db (or opencode-<id>.db)
 * with `session`, `message`, and `part` tables. `message`/`part` rows carry their JSON payload
 * in a `data` column, with id/session/message linkage in dedicated columns. The database is
 * opened read-only via `node:sqlite` (Node >= 22.5); when unavailable, only the legacy layout
 * is read. Both layouts describe the same shapes below.
 *
 * Sessions have: id, slug, version, projectID, directory, title, time.created/updated
 * Messages have: id, sessionID, role (user|assistant), time, agent, model {providerID, modelID}, tokens, cost
 * Parts have: id, sessionID, messageID, type (text|tool|step-start|step-finish), text, tool, callID, state, tokens, cost
 */

import * as fs from 'fs';
import * as path from 'path';
import { Session, SessionRequest } from './types';
import { assertTrustedPath, createRequest, createSession, detectDevcontainerFromRequests } from './parser-shared';
import { canonicalizeReasoningEffort, extractReasoningEffortFromModelId } from './helpers';
import { warnCore } from './log';
import { EditLocIndex } from './edit-loc-diff';
import { markNonHuman } from './human-turns';
import { openCodeMessageNonHumanKind } from './parser-turn-kinds';
import {
  addFileEditLoc,
  FileEditLocMap,
  mergeFileEditLoc,
  mergeRequestEditLoc,
  parseApplyPatch,
  recordContentReplacement,
  recordCreatedContent,
} from './edit-tool-diff';
import { recordedInvestigation, recordedWebDomains } from './curiosity-activity';
import { imageReferencesFromContent, type ImageReference } from './image-data';
import type { SessionSource } from './cache';
import type { TurnContextUsage } from './types';
import { RequestCacheBuilder, cacheModelName, missTokens } from './prompt-cache-usage';
import { stopReasonSample } from './call-outputs';
import { TurnContextAccumulator } from './cli-turn-context';

interface OcSession {
  id: string;
  slug?: string;
  version?: string;
  projectID?: string;
  directory?: string;
  title?: string;
  /** Set on child sessions, which the parent session's task tool created and prompted. */
  parentID?: string;
  time?: { created?: number; updated?: number };
}

interface OcMessage {
  id: string;
  sessionID: string;
  role: string;
  time?: { created?: number; completed?: number };
  parentID?: string;
  modelID?: string;
  providerID?: string;
  mode?: string;
  agent?: string;
  cost?: number;
  tokens?: { input?: number; output?: number; reasoning?: number; cache?: { read?: number; write?: number } };
  finish?: string;
  summary?: { title?: string; diffs?: OcFileDiff[] };
  variant?: string;
  model?: { providerID?: string; modelID?: string };
}

interface OcFileDiff {
  file?: string;
  path?: string;
  patch?: string;
  additions?: number;
  deletions?: number;
}

interface OcPart {
  id: string;
  sessionID: string;
  messageID: string;
  type: string;
  text?: string;
  /** OpenCode generated the text part, rather than the user typing it. */
  synthetic?: boolean;
  /** On a `compaction` part: OpenCode started the compaction itself (`false` when the user typed `/compact`). */
  auto?: boolean;
  mime?: string;
  url?: string;
  tool?: string;
  callID?: string;
  state?: { status?: string; input?: Record<string, unknown>; output?: string };
  tokens?: { input?: number; output?: number; reasoning?: number };
  cost?: number;
  reason?: string;
}

interface OpenCodeAssistantData {
  responseText: string;
  /** The assistant's own text parts, without the code its write tools wrote (which `responseText` also holds). */
  replyText: string;
  toolsUsed: string[];
  editedFiles: string[];
  referencedFiles: string[];
  modelId: string;
  totalElapsed: number | null;
  lastTs: number | null;
  /** Token totals over the request's model calls; `null` when no call logged tokens. */
  tokens: OpenCodeTokenTotals | null;
  /** The request's last and largest prompt among its model calls. */
  contextUsage?: TurnContextUsage;
  editLocs: FileEditLocMap;
  answerEvidence: SessionRequest['answerEvidence'];
  investigationDelegations: ('research' | 'explore')[];
  webDomains: string[];
}

interface OpenCodeTokenTotals {
  /** Prompt tokens: uncached input plus the tokens read from and written to the cache. */
  prompt: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** A call logged a `tokens.cache` entry; otherwise the cache fields stay null (not reported). */
  cacheReported: boolean;
}

const WRITE_TOOLS = new Set(['write', 'edit', 'create', 'patch', 'apply_patch']);
const READ_TOOLS = new Set(['read', 'glob', 'grep', 'ls', 'find']);

/** The subset of `node:sqlite` this parser uses, so the module stays optional at build time. */
interface SqliteDatabase {
  prepare(sql: string): { all(...parameters: string[]): unknown[] };
  close(): void;
}

interface SqliteModule {
  DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => SqliteDatabase;
}

let sqliteModule: SqliteModule | null | undefined;

/**
 * `node:sqlite` only exists on Node >= 22.5 (unflagged from 22.13) and is absent from some
 * Electron builds. It is loaded lazily so an unavailable module degrades to "no OpenCode
 * database support" instead of throwing while the parser bundle is being loaded, which would
 * take down every harness.
 */
function loadSqlite(): SqliteModule | null {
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

function readJsonSafe<T>(filePath: string): T | null {
  try {
    assertTrustedPath(filePath);
    return JSON.parse(fs.readFileSync(filePath, 'utf-8')) as T;
  } catch {
    return null;
  }
}

function readAllJsonInDir<T>(dir: string): T[] {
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function projectNameFromDir(directory: string): string {
  return directory.replaceAll('\\', '/').replace(/\/+$/, '').split('/').pop() || 'unknown';
}

function getOpenCodeUserText(msg: OcMessage, partsByMsg: Map<string, OcPart[]>): string {
  const userParts = partsByMsg.get(msg.id) || [];
  const userTextFromParts = userParts
    .filter(part => part.type === 'text' && part.text)
    .map(part => part.text!)
    .join('\n');
  return userTextFromParts || msg.summary?.title || '';
}

/** The assistant messages answering each user message, by its ID: those naming it as their parent (`parentID`), and
 *  those naming no user message, from it up to the next user message. A late answer to an earlier prompt can arrive
 *  after a later one, so arrival order alone can give it to the wrong turn. One pass over the time-sorted messages. */
function assistantMessagesByUser(messages: readonly OcMessage[]): Map<string, OcMessage[]> {
  const userIds = new Set(messages.filter(m => m.role === 'user').map(m => m.id));
  const byUser = new Map<string, OcMessage[]>();
  let current: string | undefined;
  for (const m of messages) {
    if (m.role === 'user') { current = m.id; continue; }
    if (m.role !== 'assistant') continue;
    const owner = m.parentID && userIds.has(m.parentID) ? m.parentID : current;
    if (!owner) continue;
    if (!byUser.has(owner)) byUser.set(owner, []);
    byUser.get(owner)?.push(m);
  }
  return byUser;
}

function applyOpenCodePart(
  part: OcPart,
  data: Pick<OpenCodeAssistantData, 'toolsUsed' | 'editedFiles' | 'referencedFiles' | 'editLocs' | 'investigationDelegations' | 'webDomains'>,
  textParts: string[],
): void {
  if (part.type === 'text' && part.text) {
    textParts.push(part.text);
    return;
  }

  if (part.type !== 'tool' || !part.tool) return;

  data.toolsUsed.push(part.tool);
  const input = part.state?.input || {};
  data.webDomains.push(...recordedWebDomains(part.tool, input));
  const role = recordedInvestigation(part.tool, input);
  if (role && !data.investigationDelegations.includes(role)) data.investigationDelegations.push(role);
  const toolLower = part.tool.toLowerCase();
  const toolSucceeded = part.state?.status === undefined || part.state.status === 'completed';
  if (!toolSucceeded && WRITE_TOOLS.has(toolLower)) return;
  if (toolLower === 'patch' || toolLower === 'apply_patch') {
    const patch = typeof input.patch === 'string' ? input.patch
      : typeof input.input === 'string' ? input.input
        : '';
    const patchEdits = parseApplyPatch(patch);
    mergeFileEditLoc(data.editLocs, patchEdits);
    for (const file of patchEdits.keys()) data.editedFiles.push(file);
  }
  const filePath = typeof input.filePath === 'string'
    ? input.filePath
    : typeof input.file_path === 'string'
      ? input.file_path
      : typeof input.path === 'string'
        ? input.path
        : null;
  if (!filePath) return;

  if (WRITE_TOOLS.has(toolLower)) {
    data.editedFiles.push(filePath);
    const previous = typeof input.old_string === 'string' ? input.old_string
      : typeof input.old_str === 'string' ? input.old_str
        : '';
    const next = typeof input.new_string === 'string' ? input.new_string
      : typeof input.new_str === 'string' ? input.new_str
        : '';
    if (previous || next) {
      recordContentReplacement(data.editLocs, filePath, previous, next);
    } else {
      const written = typeof input.content === 'string' ? input.content
        : typeof input.code === 'string' ? input.code
          : '';
      if (written && toolLower !== 'patch' && toolLower !== 'apply_patch') {
        recordCreatedContent(data.editLocs, filePath, written);
      }
    }
    // Include generated code content so extractCodeBlocks() can detect AI-produced code.
    // Write tools store the code in various input fields; also check state.output.
    const content = typeof input.content === 'string' ? input.content
      : typeof input.code === 'string' ? input.code
        : typeof input.new_string === 'string' ? input.new_string
          : typeof part.state?.output === 'string' ? part.state.output
            : null;
    if (content) {
      const ext = filePath.split('.').pop() || 'unknown';
      textParts.push(`\n\`\`\`${ext}\n${content}\n\`\`\`\n`);
    }
  } else if (READ_TOOLS.has(toolLower)) {
    data.referencedFiles.push(filePath);
  }
}

/** Token totals over every model call of a request, and its context from the calls' prompts. OpenCode writes
 *  one assistant message per model call (one step: its `tokens` equal its `step-finish` part's), and
 *  `tokens.input` excludes the cached tokens. */
function addOpenCodeTokens(data: OpenCodeAssistantData, assistantMessages: OcMessage[]): void {
  const context = new TurnContextAccumulator();
  for (const message of assistantMessages) {
    const tokens = message.tokens;
    if (!tokens) continue;
    const cacheRead = tokenCount(tokens.cache?.read);
    const cacheWrite = tokenCount(tokens.cache?.write);
    const prompt = tokenCount(tokens.input) + cacheRead + cacheWrite;
    const totals = data.tokens ??= { prompt: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheReported: false };
    totals.prompt += prompt;
    totals.output += tokenCount(tokens.output);
    totals.cacheRead += cacheRead;
    totals.cacheWrite += cacheWrite;
    if (tokens.cache) totals.cacheReported = true;
    context.addCall({ stream: 'main', inputTokens: prompt, maxPromptTokens: null });
  }
  const contextUsage = context.result();
  if (contextUsage) data.contextUsage = contextUsage;
}

function collectAssistantData(
  assistantMessages: OcMessage[],
  partsByMsg: Map<string, OcPart[]>,
  userTs: number | null,
  lastTs: number | null,
): OpenCodeAssistantData {
  const data: OpenCodeAssistantData = {
    responseText: '',
    replyText: '',
    toolsUsed: [],
    editedFiles: [],
    referencedFiles: [],
    modelId: '',
    totalElapsed: null,
    lastTs,
    tokens: null,
    editLocs: new Map(),
    answerEvidence: 'missing',
    investigationDelegations: [],
    webDomains: [],
  };
  const assistantMsg = assistantMessages[0];
  if (!assistantMsg) return data;

  // The turn's work ends with its last assistant message, not its first (tool loops log several).
  const ends = assistantMessages.map(message => message.time?.completed || message.time?.created || 0).filter(ts => ts > 0);
  const assistantTs = ends.length > 0 ? Math.max(...ends) : null;
  if (assistantTs && (!data.lastTs || assistantTs > data.lastTs)) data.lastTs = assistantTs;
  if (userTs && assistantTs) data.totalElapsed = assistantTs - userTs;

  data.modelId = assistantMsg.modelID || '';
  addOpenCodeTokens(data, assistantMessages);

  const textParts: string[] = [];
  for (const message of assistantMessages) {
    const parts = partsByMsg.get(message.id) || [];
    const hasText = parts.some(part => part.type === 'text' && part.text?.trim());
    data.answerEvidence = hasText && (message.finish === 'stop' || message.finish === 'end_turn') ? 'final'
      : hasText && !message.finish && !parts.some(part => part.type === 'tool') ? 'legacy' : 'missing';
    for (const part of parts) applyOpenCodePart(part, data, textParts);
  }
  data.responseText = textParts.join('\n');
  data.replyText = assistantMessages.flatMap(message => (partsByMsg.get(message.id) || []).filter(part => part.type === 'text' && part.text).map(part => part.text!)).join('\n');

  return data;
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

function getOpenCodeWorkspace(rawSession: OcSession): { wsId: string; wsName: string } {
  return {
    wsId: `opencode-${rawSession.id}`,
    wsName: rawSession.directory
      ? projectNameFromDir(rawSession.directory)
      : rawSession.title || rawSession.slug || 'unknown',
  };
}

function buildOpenCodeRequest(
  msg: OcMessage,
  partsByMsg: Map<string, OcPart[]>,
  assistantData: OpenCodeAssistantData,
  userTs: number | null,
  editLocIndex?: EditLocIndex,
): SessionRequest {
  const tokens = assistantData.tokens;
  const hasSummaryDiffs = Array.isArray(msg.summary?.diffs);
  const summaryLocs: FileEditLocMap = new Map();
  for (const diff of msg.summary?.diffs ?? []) {
    const file = diff.file || diff.path || '';
    if (file && typeof diff.additions === 'number' && typeof diff.deletions === 'number') {
      addFileEditLoc(summaryLocs, file, diff.additions, diff.deletions);
    } else if (typeof diff.patch === 'string') {
      mergeFileEditLoc(summaryLocs, parseApplyPatch(diff.patch));
    }
  }
  const exactLocs = hasSummaryDiffs ? summaryLocs : assistantData.editLocs;
  const imageCount = imageReferencesFromContent(partsByMsg.get(msg.id)).length;
  mergeRequestEditLoc(editLocIndex, msg.id, exactLocs, hasSummaryDiffs);

  return createRequest({
    requestId: msg.id,
    userEventId: msg.id,
    answerEvidence: assistantData.answerEvidence,
    timestamp: userTs,
    messageText: getOpenCodeUserText(msg, partsByMsg),
    variableKinds: imageCount > 0 ? { image: imageCount } : {},
    responseText: assistantData.responseText,
    replyText: assistantData.replyText,
    agentName: msg.agent || 'OpenCode',
    agentMode: msg.agent || 'build',
    modelId: assistantData.modelId,
    toolsUsed: assistantData.toolsUsed,
    investigationDelegations: assistantData.investigationDelegations,
    webDomains: [...new Set(assistantData.webDomains)],
    editedFiles: hasSummaryDiffs
      ? [...exactLocs.keys()]
      : [...new Set([...assistantData.editedFiles, ...exactLocs.keys()])],
    referencedFiles: [...new Set(assistantData.referencedFiles)],
    totalElapsed: assistantData.totalElapsed,
    // promptTokens = the input of every model call in the turn (uncached input + cache read + cache write);
    // the context size is in contextUsage. Cached portions are tracked separately for billing.
    promptTokens: tokens ? tokens.prompt : null,
    completionTokens: tokens ? tokens.output : null,
    // null: no cache usage was reported. 0: it was reported with no cache reads or writes (caching off).
    cacheReadTokens: tokens?.cacheReported ? tokens.cacheRead : null,
    cacheWriteTokens: tokens?.cacheReported ? tokens.cacheWrite : null,
    // OpenCode stores reasoning effort as "variant" on user messages
    reasoningEffort: canonicalizeReasoningEffort(msg.variant)
      ?? extractReasoningEffortFromModelId(assistantData.modelId),
    ...(assistantData.contextUsage ? { contextUsage: assistantData.contextUsage } : {}),
  });
}

/**
 * Marks the prompts OpenCode generated itself and, in a child session (one the parent session's task tool
 * created), the prompts its parent agent sent. A message keeps the more specific kind OpenCode recorded.
 */
function markOpenCodeTurns(requests: SessionRequest[], partsByMsg: Map<string, OcPart[]>, childSession: boolean): void {
  for (const request of requests) {
    const kind = openCodeMessageNonHumanKind(partsByMsg.get(request.requestId)) ?? (childSession ? 'subagent' : undefined);
    if (kind) markNonHuman(request, kind);
  }
}

function tokenCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/** Cache usage of every model call of a request, and whether each stopped at the output-token limit
 *  (`finish: length`; unknown while a call has no `finish`). OpenCode writes one assistant message per call,
 *  and its `tokens.input` excludes the cached tokens. */
function openCodeRequestCache(assistantMessages: OcMessage[], cacheState: { sawMain: boolean }): Pick<SessionRequest, 'promptCache' | 'callRowsWithoutCacheData'> {
  const builder = new RequestCacheBuilder();
  for (const message of assistantMessages) {
    const tokens = message.tokens;
    if (!tokens) continue;
    const model = cacheModelName(message.modelID || message.model?.modelID);
    const truncated = typeof message.finish === 'string' && message.finish ? message.finish === 'length' : null;
    // A message whose tokens carry no cache entry didn't report cache usage; don't count it as uncached. Its stop
    // reason still counts, on a row without cache data.
    if (!tokens.cache) {
      const input = tokenCount(tokens.input);
      if (input > 0) builder.addCallWithoutCacheData('main', model, { input, outputs: stopReasonSample(truncated) });
      continue;
    }
    const cacheRead = tokenCount(tokens.cache.read);
    const cacheWrite = tokenCount(tokens.cache.write);
    const sample = { input: tokenCount(tokens.input) + cacheRead + cacheWrite, cacheRead, cacheWrite };
    if (sample.input <= 0) continue;
    builder.addCall('main', model, { ...sample, outputs: stopReasonSample(truncated) });
    if (!cacheState.sawMain) {
      cacheState.sawMain = true;
      builder.addColdStart(missTokens(sample), undefined);
    }
  }
  const promptCache = builder.take();
  const callRowsWithoutCacheData = builder.takeRowsWithoutCacheData();
  return { ...(promptCache ? { promptCache } : {}), ...(callRowsWithoutCacheData ? { callRowsWithoutCacheData } : {}) };
}

function buildOpenCodeSession(
  rawSession: OcSession,
  rawMessages: OcMessage[],
  partsByMsg: Map<string, OcPart[]>,
  editLocIndex?: EditLocIndex,
): Session | null {
  if (!rawSession.id) return null;

  rawMessages.sort((a, b) => (a.time?.created || 0) - (b.time?.created || 0));
  if (rawMessages.length === 0) return null;

  const { wsId, wsName } = getOpenCodeWorkspace(rawSession);
  const requests: SessionRequest[] = [];
  const cacheState = { sawMain: false };
  let firstTs: number | null = null;
  let lastTs: number | null = null;
  const answers = assistantMessagesByUser(rawMessages);

  for (let i = 0; i < rawMessages.length; i++) {
    const msg = rawMessages[i];
    if (msg.role !== 'user') continue;

    const userTs = msg.time?.created || null;
    if (userTs && (!firstTs || userTs < firstTs)) firstTs = userTs;

    const assistantMessages = answers.get(msg.id) ?? [];
    const assistantData = collectAssistantData(assistantMessages, partsByMsg, userTs, lastTs);
    lastTs = assistantData.lastTs;
    const request = buildOpenCodeRequest(msg, partsByMsg, assistantData, userTs, editLocIndex);
    Object.assign(request, openCodeRequestCache(assistantMessages, cacheState));
    requests.push(request);
  }

  if (requests.length === 0) return null;
  markOpenCodeTurns(requests, partsByMsg, Boolean(rawSession.parentID));

  return createSession({
    sessionId: rawSession.id,
    workspaceId: wsId,
    workspaceName: wsName,
    location: 'terminal',
    harness: 'OpenCode',
    creationDate: firstTs || (rawSession.time?.created || null),
    lastMessageDate: lastTs || (rawSession.time?.updated || null),
    requests,
    hasDevcontainer: detectDevcontainerFromRequests(requests, rawSession.directory),
    workspaceRootPath: rawSession.directory || undefined,
    ...(rawSession.parentID && rawSession.parentID !== rawSession.id ? { parentSessionId: rawSession.parentID } : {}),
  });
}

function parseLegacyOpenCodeSessions(storageDir: string, editLocIndex?: EditLocIndex, sessionId?: string): Session[] {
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

function queryOpenCodeDatabase<T>(database: SqliteDatabase, sql: string, ...parameters: string[]): T[] {
  try {
    return database.prepare(sql).all(...parameters) as T[];
  } catch (error) {
    warnCore('parser-opencode', 'Could not query OpenCode database', error);
    return [];
  }
}

interface OcDbSessionRow {
  id: string;
  projectID?: string;
  parentID?: string | null;
  directory?: string;
  title?: string;
  slug?: string;
  created?: number;
  updated?: number;
}

interface OcDbDataRow {
  id: string;
  sessionID: string;
  messageID?: string;
  created?: number;
  completed?: number;
  data: string;
}

function decodeOpenCodeMessage(row: OcDbDataRow): OcMessage | null {
  try {
    const data: unknown = JSON.parse(row.data);
    if (!isRecord(data)) return null;
    const time = isRecord(data.time) ? data.time : {};
    return {
      ...data,
      id: row.id,
      sessionID: row.sessionID,
      role: typeof data.role === 'string' ? data.role : '',
      time: {
        created: typeof time.created === 'number' ? time.created : row.created,
        completed: typeof time.completed === 'number' ? time.completed : row.completed,
      },
    } as OcMessage;
  } catch {
    return null;
  }
}

function decodeOpenCodePart(row: OcDbDataRow): OcPart | null {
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

function parseOpenCodeDatabase(dbPath: string, editLocIndex?: EditLocIndex, sessionId?: string): Session[] {
  assertTrustedPath(dbPath);
  const sqlite = loadSqlite();
  if (!sqlite) return [];
  let database: SqliteDatabase;
  try {
    database = new sqlite.DatabaseSync(dbPath, { readOnly: true });
  } catch (error) {
    warnCore('parser-opencode', 'Could not open OpenCode database', error);
    return [];
  }

  const parameters = sessionId === undefined ? [] : [sessionId];
  const sessionFilter = sessionId === undefined ? '' : ' WHERE id = ?';
  const dataFilter = sessionId === undefined ? '' : ' WHERE session_id = ?';
  // Older databases have no `session.parent_id`; selecting it there would fail the whole query.
  const parentColumn = queryOpenCodeDatabase<{ name?: unknown }>(database, 'PRAGMA table_info(session)')
    .some(column => column.name === 'parent_id') ? 'parent_id AS parentID, ' : '';
  const rawSessions = queryOpenCodeDatabase<OcDbSessionRow>(database,
    `SELECT id, project_id AS projectID, ${parentColumn}directory, title, slug, `
      + `time_created AS created, time_updated AS updated FROM session${sessionFilter} ORDER BY time_created`, ...parameters);
  const messageRows = queryOpenCodeDatabase<OcDbDataRow>(database,
    'SELECT id, session_id AS sessionID, time_created AS created, '
      + `time_updated AS completed, data FROM message${dataFilter} ORDER BY session_id, time_created, id`, ...parameters);
  const partRows = queryOpenCodeDatabase<OcDbDataRow>(database,
    'SELECT id, session_id AS sessionID, message_id AS messageID, '
      + `time_created AS created, time_updated AS completed, data FROM part${dataFilter} `
      + 'ORDER BY session_id, time_created, id', ...parameters);
  database.close();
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
