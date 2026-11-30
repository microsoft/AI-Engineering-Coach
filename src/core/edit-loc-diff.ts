/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/*
 * Incremental, tool-agnostic line counting for VS Code chatEditingSessions.
 *
 * VS Code persists a timeline of edit operations per agent session. Models that use
 * apply_patch (OpenAI/Codex) re-serialize the WHOLE file as a `textEdit` after every
 * small change, so naively summing the lines in each payload counts the unchanged body
 * of a file many times over. Models that use ranged string-replace edits (Anthropic)
 * conversely under-count, since only inserted newlines were tallied.
 *
 * This module reconstructs each file version from its baseline and counts only the lines
 * that are new compared to the previous version of that same file. The diff is a linear
 * multiset comparison of line hashes, so it stays O(payload chars) — the same asymptotic
 * class as the previous newline scan — while removing the per-tool bias.
 */

/** A monaco-style range as serialized in the edit-state timeline (1-based, end-exclusive). */
export interface RangeLike {
  startLineNumber?: number;
  startColumn?: number;
  endLineNumber?: number;
  endColumn?: number;
}

/** A single text edit within a `textEdit` operation. */
export interface TextEditLike {
  range?: RangeLike;
  text?: string;
}

/** A file operation entry from `timeline.operations`. */
export interface EditOpLike {
  type: string;
  requestId?: string;
  uri?: { external?: string };
  oldUri?: { external?: string };
  newUri?: { external?: string };
  epoch?: number;
  edits?: TextEditLike[];
  cellEdits?: NotebookCellEditLike[];
  initialContent?: string;
  finalContent?: string;
}

/** The code-bearing subset of VS Code notebook cell edit operations. */
export interface NotebookCellEditLike {
  editType?: number;
  count?: number;
  cells?: { source?: string }[];
}

/** A baseline entry from `timeline.fileBaselines` (full pre-edit content for a request). */
export interface FileBaselineLike {
  uri?: { external?: string };
  requestId?: string;
  content?: string;
}

/** The `timeline` object inside a chatEditingSessions `state.json`. */
export interface EditTimelineLike {
  operations?: EditOpLike[];
  fileBaselines?: [string, FileBaselineLike][];
  currentEpoch?: number;
}

/** Resolves the session-initial content for a file URI (read from `contents/<hash>`). */
export type InitialContentResolver = (uriExternal: string) => string | undefined;

/** Lines the model added and removed for a single (request, file) cell. */
export interface EditLoc {
  added: number;
  removed: number;
}

/** Per-request, per-file produced-line tallies: requestId -> fileUri -> {added, removed}. */
export type EditLocIndex = Map<string, Map<string, EditLoc>>;

/** One index write, in the order the parser made it: reset a request, add to a cell, or
 *  set a request when it is absent. A parallel parse replays these in workspace order, so the
 *  index is the same as a serial parse makes. */
export type EditLocOp =
  | ['reset', string]
  | ['add', string, string, number, number]
  | ['merge', string, Array<[string, EditLoc]>];

const editLocJournals = new WeakMap<EditLocIndex, EditLocOp[]>();

/** Records every later write to `index` and returns the list that receives them. */
export function journalEditLocIndex(index: EditLocIndex): EditLocOp[] {
  const ops: EditLocOp[] = [];
  editLocJournals.set(index, ops);
  return ops;
}

export function recordEditLocOp(index: EditLocIndex, op: EditLocOp): void {
  editLocJournals.get(index)?.push(op);
}

/** Replaces a request's tallies with an empty map. */
export function resetEditLoc(editLocIndex: EditLocIndex, reqId: string): void {
  recordEditLocOp(editLocIndex, ['reset', reqId]);
  editLocIndex.set(reqId, new Map());
}

/** Sets a request's tallies unless the index already has the request. */
export function setEditLocIfAbsent(editLocIndex: EditLocIndex, reqId: string, files: Array<[string, EditLoc]>): void {
  recordEditLocOp(editLocIndex, ['merge', reqId, files]);
  if (editLocIndex.has(reqId)) return;
  editLocIndex.set(reqId, new Map(files.map(([file, delta]) => [file, { added: delta.added, removed: delta.removed }])));
}

/** Applies the recorded writes to `editLocIndex` in their order. */
export function replayEditLocOps(editLocIndex: EditLocIndex, ops: readonly EditLocOp[]): void {
  for (const op of ops) {
    if (op[0] === 'reset') resetEditLoc(editLocIndex, op[1]);
    else if (op[0] === 'add') addEditLoc(editLocIndex, op[1], op[2], op[3], op[4]);
    else setEditLocIfAbsent(editLocIndex, op[1], op[2]);
  }
}

const NEWLINE = 10;
const MAX_INCREMENTAL_SPAN_LINES = 512;

interface LineState {
  content: string;
  lineStarts: number[];
  hashes: number[];
}

interface ResolvedEditRange {
  start: number;
  end: number;
  startLineIndex: number;
  endLineIndex: number;
}

interface IncrementalEditResult {
  nextState: LineState;
  diff: EditLoc;
}

interface LineStartSplice {
  nextContent: string;
  startLineIndex: number;
  endLineIndex: number;
  regionStart: number;
  newRegionEnd: number;
  delta: number;
}

/**
 * Invokes `cb` once per logical line, matching `countLines`: one call per newline plus a
 * final call when the text does not end in a newline. Empty text yields no calls, and a
 * trailing newline is not counted as an extra empty line. This keeps the multiset diff
 * consistent with `countLines`, so toggling the EOF newline (`"a\n"` ⇄ `"a"`) is a no-op.
 */
function forEachLineHash(text: string, cb: (hash: number, nextStart?: number) => void, start = 0, end = text.length): void {
  let hash = 5381;
  for (let i = start; i < end; i++) {
    const ch = text.charCodeAt(i);
    if (ch === NEWLINE) {
      cb(hash, i + 1);
      hash = 5381;
    } else {
      hash = Math.imul(hash, 33) ^ ch;
    }
  }
  if (end > start && text.charCodeAt(end - 1) !== NEWLINE) cb(hash);
}

function buildLineState(content: string): LineState {
  const lineStarts: number[] = [0];
  const hashes: number[] = [];
  forEachLineHash(content, (hash, nextStart) => {
    hashes.push(hash);
    if (nextStart !== undefined) lineStarts.push(nextStart);
  });
  return { content, lineStarts, hashes };
}

/** Logical line count: newlines plus a final line when the text does not end in a newline. '' -> 0. */
export function countLines(text: string): number {
  if (text.length === 0) return 0;
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === NEWLINE) n++;
  }
  if (text.charCodeAt(text.length - 1) !== NEWLINE) n++;
  return n;
}

/**
 * Counts how many lines of `next` are new compared to `prev`, treating lines as an
 * unordered multiset. Reworked or reordered lines that already existed are not counted;
 * lines that were replaced are counted as new. Linear in the size of both inputs.
 */
export function countAddedLines(prev: string, next: string): number {
  const counts = new Map<number, number>();
  forEachLineHash(prev, h => counts.set(h, (counts.get(h) ?? 0) + 1));
  let added = 0;
  forEachLineHash(next, h => {
    const c = counts.get(h);
    if (c && c > 0) {
      counts.set(h, c - 1);
    } else {
      added++;
    }
  });
  return added;
}

/**
 * Counts, in a single multiset pass, how many lines of `next` are new versus `prev`
 * (`added`) and how many lines of `prev` are gone from `next` (`removed`). Lines are
 * treated as an unordered multiset, so reordering counts as neither. Linear in both inputs.
 */
export function countAddedRemoved(prev: string, next: string): EditLoc {
  return countAddedRemovedHashes(buildLineState(prev).hashes, buildLineState(next).hashes);
}

function countAddedRemovedHashes(prevHashes: readonly number[], nextHashes: readonly number[]): EditLoc {
  const counts = new Map<number, number>();
  for (const h of prevHashes) counts.set(h, (counts.get(h) ?? 0) + 1);
  let added = 0;
  for (const h of nextHashes) {
    const c = counts.get(h);
    if (c && c > 0) {
      counts.set(h, c - 1);
    } else {
      added++;
    }
  }
  const matched = nextHashes.length - added;
  return { added, removed: prevHashes.length - matched };
}

function hashLineSegment(text: string, start: number, end: number): number[] {
  const hashes: number[] = [];
  forEachLineHash(text, hash => hashes.push(hash), start, end);
  return hashes;
}

function maxColumnForLine(state: LineState, lineIndex: number): number {
  const lineStart = state.lineStarts[lineIndex];
  if (lineStart === undefined) return 0;
  const nextLineStart = state.lineStarts[lineIndex + 1];
  if (nextLineStart !== undefined) return nextLineStart - lineStart;
  return state.content.length - lineStart + 1;
}

function resolveBoundedRange(state: LineState, range: RangeLike | undefined): ResolvedEditRange | undefined {
  if (!range || typeof range.startLineNumber !== 'number') return undefined;
  const startLineIndex = (range.startLineNumber | 0) - 1;
  const endLineIndex = ((range.endLineNumber ?? range.startLineNumber) | 0) - 1;
  const startColumn = range.startColumn ?? 1;
  const endColumn = range.endColumn ?? range.startColumn ?? 1;
  if (startLineIndex < 0 || endLineIndex < 0) return undefined;
  if (startLineIndex >= state.lineStarts.length || endLineIndex >= state.lineStarts.length) return undefined;
  if (startColumn < 1 || endColumn < 1) return undefined;
  if (startColumn > maxColumnForLine(state, startLineIndex)) return undefined;
  if (endColumn > maxColumnForLine(state, endLineIndex)) return undefined;
  if (endLineIndex - startLineIndex > MAX_INCREMENTAL_SPAN_LINES) return undefined;

  const startLineStart = state.lineStarts[startLineIndex];
  const endLineStart = state.lineStarts[endLineIndex];
  if (startLineStart === undefined || endLineStart === undefined) return undefined;
  const start = startLineStart + startColumn - 1;
  const end = endLineStart + endColumn - 1;
  if (end < start) return undefined;
  return { start, end, startLineIndex, endLineIndex };
}

function lineBoundaryAfter(state: LineState, lineIndex: number): number {
  return state.lineStarts[lineIndex + 1] ?? state.content.length;
}

function spliceLineStarts(prevLineStarts: readonly number[], splice: LineStartSplice): number[] {
  const nextLineStarts = prevLineStarts.slice(0, splice.startLineIndex + 1);
  for (let i = splice.regionStart; i < splice.newRegionEnd; i++) {
    if (splice.nextContent.charCodeAt(i) === NEWLINE) nextLineStarts.push(i + 1);
  }
  let lastLineStart = nextLineStarts[nextLineStarts.length - 1] ?? 0;
  for (let i = splice.endLineIndex + 1; i < prevLineStarts.length; i++) {
    const prevLineStart = prevLineStarts[i];
    if (prevLineStart === undefined) continue;
    const shifted = prevLineStart + splice.delta;
    if (shifted > lastLineStart) {
      nextLineStarts.push(shifted);
      lastLineStart = shifted;
    }
  }
  return nextLineStarts;
}

function tryApplyIncrementalEdit(prevState: LineState, edits: TextEditLike[] | undefined): IncrementalEditResult | undefined {
  if (!edits || edits.length !== 1) return undefined;
  const edit = edits[0];
  if (!edit) return undefined;
  const resolved = resolveBoundedRange(prevState, edit.range);
  if (!resolved) return undefined;

  const text = edit.text ?? '';
  const oldRegionStart = prevState.lineStarts[resolved.startLineIndex];
  if (oldRegionStart === undefined) return undefined;
  const oldRegionEnd = lineBoundaryAfter(prevState, resolved.endLineIndex);
  const delta = text.length - (resolved.end - resolved.start);
  const nextContent = prevState.content.slice(0, resolved.start) + text + prevState.content.slice(resolved.end);
  const newRegionEnd = oldRegionEnd + delta;
  const nextLineStarts = spliceLineStarts(prevState.lineStarts, {
    nextContent,
    startLineIndex: resolved.startLineIndex,
    endLineIndex: resolved.endLineIndex,
    regionStart: oldRegionStart,
    newRegionEnd,
    delta,
  });

  const oldStartHashIndex = Math.min(resolved.startLineIndex, prevState.hashes.length);
  const oldEndHashIndex = Math.min(resolved.endLineIndex + 1, prevState.hashes.length);
  const oldRegionHashes = prevState.hashes.slice(oldStartHashIndex, oldEndHashIndex);
  const newRegionHashes = hashLineSegment(nextContent, oldRegionStart, newRegionEnd);
  const nextHashes = prevState.hashes.slice();
  nextHashes.splice(oldStartHashIndex, oldEndHashIndex - oldStartHashIndex, ...newRegionHashes);

  return {
    nextState: { content: nextContent, lineStarts: nextLineStarts, hashes: nextHashes },
    diff: countAddedRemovedHashes(oldRegionHashes, newRegionHashes),
  };
}

/**
 * Edits without a range are appended (see `applyTextEditsWithLineStarts`). Streamed writes log
 * one such edit per chunk, so extend `state` in place: resume the hash of an unterminated last
 * line and hash only the new text, instead of rehashing the whole file for every chunk. Only the
 * last line and the new lines can differ, so their multiset diff equals the whole-file diff.
 */
function tryApplyAppend(state: LineState, edits: TextEditLike[] | undefined): EditLoc | undefined {
  if (!edits || edits.length === 0) return undefined;
  for (const edit of edits) {
    if (edit?.range && typeof edit.range.startLineNumber === 'number') return undefined;
  }
  const text = edits.map(edit => edit?.text ?? '').join('');
  const { content, lineStarts, hashes } = state;
  // The last line has a hash but no newline exactly when there are as many hashes as lines.
  const unterminated = hashes.length === lineStarts.length;
  const oldRegion = unterminated ? [hashes[hashes.length - 1]] : [];
  let hash = unterminated ? hashes.pop()! : 5381;
  const newRegion: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === NEWLINE) {
      newRegion.push(hash);
      lineStarts.push(content.length + i + 1);
      hash = 5381;
    } else {
      hash = Math.imul(hash, 33) ^ ch;
    }
  }
  if (text.length > 0 ? text.charCodeAt(text.length - 1) !== NEWLINE : unterminated) newRegion.push(hash);
  for (const h of newRegion) hashes.push(h);
  state.content = content + text;
  return countAddedRemovedHashes(oldRegion, newRegion);
}

/**
 * Reconstructs the file content after applying a `textEdit` operation's edits to `content`.
 * Ranges are 1-based line/column and end-exclusive (monaco semantics). Edits are applied
 * bottom-up so earlier offsets remain valid. Edits without a range are appended.
 */
export function applyTextEdits(content: string, edits: TextEditLike[] | undefined): string {
  if (!edits || edits.length === 0) return content;

  return applyTextEditsWithLineStarts(content, edits, buildLineState(content).lineStarts);
}

function applyTextEditsWithLineStarts(content: string, edits: TextEditLike[], lineStart: readonly number[]): string {
  if (edits.length === 0) return content;

  const offsetOf = (line: number, col: number): number => {
    const li = (line | 0) - 1;
    if (li >= lineStart.length) return content.length;
    let off = lineStart[Math.max(li, 0)] + Math.max((col | 0) - 1, 0);
    if (off < 0) off = 0;
    if (off > content.length) off = content.length;
    return off;
  };

  const resolved: { start: number; end: number; text: string }[] = [];
  const appended: string[] = [];
  for (const e of edits) {
    const text = e?.text ?? '';
    const r = e?.range;
    if (!r || typeof r.startLineNumber !== 'number') {
      appended.push(text);
      continue;
    }
    let start = offsetOf(r.startLineNumber, r.startColumn ?? 1);
    let end = offsetOf(r.endLineNumber ?? r.startLineNumber, r.endColumn ?? r.startColumn ?? 1);
    if (end < start) {
      const tmp = start;
      start = end;
      end = tmp;
    }
    resolved.push({ start, end, text });
  }

  resolved.sort((a, b) => b.start - a.start || b.end - a.end);
  // Keep the edited suffix in reverse piece order. Everything before `right` is still the
  // original file, so a format operation with many ranges need not copy it for every edit.
  const suffix: string[] = [];
  let right = content.length;
  for (const { start, end, text } of resolved) {
    if (end < right) suffix.push(content.slice(end, right));
    // Overlapping ranges address the already-edited text, just as in bottom-up replay.
    let overlap = end - right;
    while (overlap > 0 && suffix.length > 0) {
      const piece = suffix.pop()!;
      if (piece.length > overlap) suffix.push(piece.slice(overlap));
      overlap -= piece.length;
    }
    if (text) suffix.push(text);
    right = start;
  }
  suffix.push(content.slice(0, right));
  return suffix.reverse().join('') + appended.join('');
}

/** Builds a `${uri}::${requestId}` -> pre-request baseline content lookup. */
function buildBaselineMap(timeline: EditTimelineLike): Map<string, string> {
  const baselineByKey = new Map<string, string>();
  for (const entry of timeline.fileBaselines ?? []) {
    const baseline = entry?.[1];
    const uri = baseline?.uri?.external;
    const reqId = baseline?.requestId;
    if (uri && reqId) baselineByKey.set(`${uri}::${reqId}`, baseline.content ?? '');
  }
  return baselineByKey;
}

/** Records `added`/`removed` lines against a (request, file) cell, summing into any existing value. */
export function addEditLoc(editLocIndex: EditLocIndex, reqId: string, uri: string, added: number, removed: number): void {
  recordEditLocOp(editLocIndex, ['add', reqId, uri, added, removed]);
  let fileMap = editLocIndex.get(reqId);
  if (!fileMap) {
    fileMap = new Map();
    editLocIndex.set(reqId, fileMap);
  }
  if (added <= 0 && removed <= 0) return;
  const cur = fileMap.get(uri);
  if (cur) {
    cur.added += added;
    cur.removed += removed;
  } else {
    fileMap.set(uri, { added, removed });
  }
}

/** Chooses the diff seed for a request: per-request baseline, then session-initial, then carry-over. */
function seedPrev(
  prev: string | undefined,
  uri: string,
  reqId: string,
  baselineByKey: Map<string, string>,
  resolveInitialContent?: InitialContentResolver,
): string {
  const baseline = baselineByKey.get(`${uri}::${reqId}`);
  if (baseline !== undefined) return baseline;
  if (prev === undefined) return resolveInitialContent?.(uri) ?? '';
  return prev;
}

function countNotebookAddedLines(cellEdits: NotebookCellEditLike[] | undefined): number {
  let added = 0;
  for (const edit of cellEdits ?? []) {
    // CellEditType.Replace = 1. New cell sources are exact additions for both inserts
    // and replacements. Removed sources still need a notebook snapshot to reconstruct.
    if (edit.editType !== 1) continue;
    for (const cell of edit.cells ?? []) {
      if (typeof cell.source === 'string') added += countLines(cell.source);
    }
  }
  return added;
}

/** Walks visible operations in epoch order, carrying reconstructed state across renames. */
function accumulateVisibleOps(
  operations: EditOpLike[],
  baselineByKey: Map<string, string>,
  editLocIndex: EditLocIndex,
  resolveInitialContent?: InitialContentResolver,
): void {
  const states = new Map<string, LineState>();
  const seededRequests = new Map<string, Set<string>>();

  operations.sort((a, b) => (a.epoch ?? 0) - (b.epoch ?? 0));
  for (const op of operations) {
    const reqId = op.requestId!;
    if (op.type === 'rename') {
      const oldUri = op.oldUri?.external ?? op.uri?.external;
      const newUri = op.newUri?.external;
      if (!oldUri || !newUri) continue;
      const state = states.get(oldUri)
        ?? buildLineState(seedPrev(undefined, oldUri, reqId, baselineByKey, resolveInitialContent));
      if (state) {
        states.delete(oldUri);
        states.set(newUri, state);
      }
      const seeded = seededRequests.get(oldUri) ?? new Set<string>();
      seeded.add(reqId);
      seededRequests.delete(oldUri);
      seededRequests.set(newUri, seeded);
      continue;
    }

    const uri = op.uri?.external;
    if (!uri) continue;
    let prevState = states.get(uri);
    let seededForFile = seededRequests.get(uri);
    if (!seededForFile) {
      seededForFile = new Set<string>();
      seededRequests.set(uri, seededForFile);
    }
    if (!seededForFile.has(reqId)) {
      const seeded = seedPrev(prevState?.content, uri, reqId, baselineByKey, resolveInitialContent);
      if (seeded !== prevState?.content) prevState = buildLineState(seeded);
      seededForFile.add(reqId);
    }
    prevState ??= buildLineState('');

    if (op.type === 'create') {
      const nextState = buildLineState(op.initialContent ?? '');
      const { added, removed } = countAddedRemovedHashes([], nextState.hashes);
      addEditLoc(editLocIndex, reqId, uri, added, removed);
      states.set(uri, nextState);
      continue;
    }

    if (op.type === 'delete') {
      const deletedState = op.finalContent === undefined ? prevState : buildLineState(op.finalContent);
      const { added, removed } = countAddedRemovedHashes(deletedState.hashes, []);
      addEditLoc(editLocIndex, reqId, uri, added, removed);
      states.set(uri, buildLineState(''));
      continue;
    }

    if (op.type === 'notebookEdit') {
      addEditLoc(editLocIndex, reqId, uri, countNotebookAddedLines(op.cellEdits), 0);
      continue;
    }

    const appended = tryApplyAppend(prevState, op.edits);
    if (appended) {
      addEditLoc(editLocIndex, reqId, uri, appended.added, appended.removed);
      states.set(uri, prevState);
      continue;
    }

    const incremental = tryApplyIncrementalEdit(prevState, op.edits);
    if (incremental) {
      addEditLoc(editLocIndex, reqId, uri, incremental.diff.added, incremental.diff.removed);
      states.set(uri, incremental.nextState);
    } else {
      const next = applyTextEditsWithLineStarts(prevState.content, op.edits ?? [], prevState.lineStarts);
      const nextState = buildLineState(next);
      const { added, removed } = countAddedRemovedHashes(prevState.hashes, nextState.hashes);
      addEditLoc(editLocIndex, reqId, uri, added, removed);
      states.set(uri, nextState);
    }
  }
}

/**
 * Walks a session's edit timeline and records, per request and file, the number of lines
 * the model actually produced — reconstructing each file version and counting only the
 * lines that are new versus the previous version of that file.
 *
 * `prev` (the seed for the diff) is chosen per request in priority order:
 *   1. the per-request baseline (`fileBaselines[`${uri}::${requestId}`]`) — the file's
 *      content at the start of that request, including any manual edits;
 *   2. otherwise, for the first request to touch the file, the session-initial content
 *      (resolved from `initialFileContents` via `resolveInitialContent`);
 *   3. otherwise, the reconstructed state carried over from the previous request;
 *   4. otherwise empty — the file is treated as genuinely new and counted in full.
 */
export function accumulateEditLoc(
  timeline: EditTimelineLike | undefined,
  editLocIndex: EditLocIndex,
  resolveInitialContent?: InitialContentResolver,
): void {
  const ops = timeline?.operations;
  if (!ops || ops.length === 0) return;

  const locTypes = new Set(['textEdit', 'create', 'delete', 'notebookEdit']);
  const candidates = ops.filter(op =>
    (locTypes.has(op.type) || op.type === 'rename')
    && typeof op.requestId === 'string'
    && (op.type === 'rename' || typeof op.uri?.external === 'string'),
  );

  // An empty map is meaningful: the request had authoritative edit telemetry but
  // produced no surviving delta (for example, its operations were undone or only
  // renamed a file).
  for (const reqId of new Set(
    candidates.map(op => op.requestId!),
  )) {
    // VS Code's timeline is the authoritative source for this request. Replace any
    // lower-fidelity harness delta that may have been parsed earlier.
    resetEditLoc(editLocIndex, reqId);
  }

  const currentEpoch = timeline.currentEpoch;
  const visible = typeof currentEpoch === 'number'
    ? candidates.filter(op => (op.epoch ?? 0) < currentEpoch)
    : candidates;
  const baselineByKey = buildBaselineMap(timeline);
  accumulateVisibleOps(visible, baselineByKey, editLocIndex, resolveInitialContent);
}
