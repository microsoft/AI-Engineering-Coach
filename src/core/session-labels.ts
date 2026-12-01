/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/* Session names and branches as a harness logged them, made safe to display: links, email addresses, drive and
 * home paths, and the user's own names (OS account, GitHub handles) are removed. Browser-safe: no Node imports. */

import { scrubSecrets } from './secret-scrub';

/** What to remove from a label: the user's home directory and the names that identify them. */
export interface ScrubContext {
  /** Home directory, replaced by `~` (after drive paths are replaced). */
  home?: string;
  /** OS user name and GitHub handles. Names shorter than 3 characters and generic account names (`vscode`, `root`,
   *  `runner`…) are ignored, so ordinary words survive. */
  names: string[];
  /** GitHub handles the user signed in with: the only branch prefixes removed (`handle/topic`). */
  handles?: string[];
}

const MAX_NAME = 90;
const MAX_BRANCH = 60;
const MIN_NAME = 3;

/** Account names shared by many machines and containers: they say nothing about the user and are ordinary words in
 *  names and repositories, so they are never removed. */
const GENERIC_ACCOUNTS = new Set([
  'vscode', 'codespace', 'codespaces', 'node', 'root', 'runner', 'ubuntu', 'user', 'users', 'admin', 'administrator',
  'developer', 'default', 'guest', 'vagrant', 'azureuser', 'docker', 'app', 'coder', 'gitpod', 'test', 'owner', 'home',
]);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function usableNames(names: readonly string[]): string[] {
  return [...new Set(names.map(name => name.trim()).filter(name => name.length >= MIN_NAME && !GENERIC_ACCOUNTS.has(name.toLowerCase())))]
    .sort((a, b) => b.length - a.length);
}

/** The names removed, or with `mark` replaced where they stand (in a branch, so `name/topic` doesn't pass for `topic`). */
function removeNames(value: string, names: string[], mark = ''): string {
  let out = value;
  for (const name of names) {
    const n = escapeRegExp(name);
    if (mark) {
      // `_` separates words here too: `name_topic` reads `[name]_topic`.
      out = out.replace(new RegExp(`(^|[^A-Za-z0-9])${n}(?![A-Za-z0-9])`, 'gi'), `$1${mark}`);
      continue;
    }
    // `handle/repo`, `handle-topic` and `handle_topic` keep what follows; a standalone name goes.
    out = out.replace(new RegExp(`(^|[^A-Za-z0-9_])${n}[/_-](?=[A-Za-z0-9])`, 'gi'), '$1');
    out = out.replace(new RegExp(`(^|[^A-Za-z0-9_])${n}(?![A-Za-z0-9_])`, 'gi'), '$1');
  }
  return out;
}

function tidy(value: string): string {
  return value.replaceAll(/\s+/g, ' ').replaceAll(/^[\s/_\-:·,]+|[\s/_\-:·,]+$/g, '').trim();
}

/** An unquoted drive or network path to the end of its clause. */
const DRIVE_PATH = /(?:\b[A-Za-z]:[\\/]|\\\\)[^,;)"'`\n]*/g;
/** A word that starts a drive or network path. */
const DRIVE_START = /^[("'`]?(?:[A-Za-z]:[\\/]|\\\\)/;

/** Words that join two paths in one clause (`a and b`, `a to b`): kept between them. */
const PATH_JOINERS = new Set(['and', 'or', 'to', 'from', 'into', 'onto', 'with', 'then', 'vs', 'vs.', 'versus', '&', '+', '->', '→']);

/** The index of the last word of the path starting at `words[0]`: its first word with a file extension; else, when
 *  another path starts at `words[next]`, the word before it (before a joining word such as `and`), since a path's
 *  last part can hold spaces and no extension, so nothing between the two is taken for ordinary text; else the last. */
function pathEnd(words: readonly string[], next: number): number {
  const ext = words.findIndex((w, i) => /\.[A-Za-z0-9]{1,5}$/.test(w) && (next < 0 || i < next));
  if (ext >= 0) return ext;
  if (next < 0) return words.length - 1;
  return next > 1 && PATH_JOINERS.has(words[next - 1].toLowerCase()) ? next - 2 : next - 1;
}

/** An unquoted drive or network path, spaces and all (see `pathEnd`). What follows is scrubbed again, so a second path
 *  in the clause goes too. */
function unquotedPath(match: string): string {
  const words = match.split(' ');
  const last = pathEnd(words, words.findIndex((w, i) => i > 0 && DRIVE_START.test(w)));
  const rest = words.slice(last + 1).join(' ');
  return '[path]' + (rest ? ' ' + rest.replaceAll(DRIVE_PATH, unquotedPath) : '');
}

/** Where an absolute POSIX path whose first segment holds spaces could start (`/Secret Project/…`): the segment ends at
 *  its slash, not with a space, so a slash command followed by words (`/review then see /a/b.ts`) isn't one. */
const SPACED_POSIX_START = /(^|[\s("'`:=])\/(?=[^\s/,;)"'`](?:[^/,;)"'`\n]*[^\s/,;)"'`])?\/)/g;
const FILE_WORD = /\.[A-Za-z0-9]{1,5}$/;

/** The first unquoted absolute POSIX path of two or more segments: where it starts, its text to the end of the clause,
 *  and the index of its last word (see `pathEnd`). A first segment with spaces counts only up to a later word with a file
 *  extension, before any next path, and of at most 4 words, so a slash command and the text after it stay. */
function firstPosixPath(value: string): { at: number; text: string; last: number } | null {
  const plain = /(^|[\s("'`:=])(\/[^\s/,;)"'`]+\/[^,;)"'`\n]*)/.exec(value);
  let best: { at: number; text: string; last: number } | null = null;
  if (plain) {
    const words = plain[2].split(' ');
    best = { at: plain.index + plain[1].length, text: plain[2], last: pathEnd(words, words.findIndex((w, i) => i > 0 && w.startsWith('/'))) };
  }
  for (const m of value.matchAll(SPACED_POSIX_START)) {
    const at = m.index + m[1].length;
    if (best && at >= best.at) break;
    const text = /^[^,;)"'`\n]*/.exec(value.slice(at))?.[0] ?? '';
    const segmentWords = text.slice(1, text.indexOf('/', 1)).split(' ').length;
    const words = text.split(' ');
    const next = words.findIndex((w, i) => i > 0 && w.startsWith('/'));
    const ext = words.findIndex((w, i) => i >= segmentWords - 1 && FILE_WORD.test(w) && (next < 0 || i < next));
    if (segmentWords <= 4 && ext >= 0) return { at, text, last: ext };
  }
  return best;
}

/** Unquoted absolute POSIX paths of two or more segments, spaces and all (see `firstPosixPath`). */
function posixPaths(value: string): string {
  const found = firstPosixPath(value);
  if (!found) return value;
  const rest = found.text.split(' ').slice(found.last + 1).join(' ');
  return value.slice(0, found.at) + '[path]' + (rest ? ' ' + posixPaths(rest) : '') + posixPaths(value.slice(found.at + found.text.length));
}

/** A label without links, email addresses, drive or UNC paths, the home directory or the user's names. */
export function scrubLabel(value: string, ctx: ScrubContext, max = MAX_NAME, nameMark = ''): string {
  let out = value
    .replaceAll(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[link]')
    .replaceAll(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '[email]')
    // A quoted path is one path, spaces and all; an unquoted one goes on through later words that carry a separator.
    .replaceAll(/(["'`])(?:[A-Za-z]:[\\/]|\\\\)[^"'`\n]*\1/g, '[path]')
    .replaceAll(DRIVE_PATH, unquotedPath)
    .replaceAll(/(["'`])\/[^"'`\n/]+\/[^"'`\n]*\1/g, '[path]');
  if (ctx.home && ctx.home.length > 1) {
    const home = ctx.home.replace(/[\\/]+$/, '');
    const variants = new Set([home, home.replaceAll('\\', '/'), home.replaceAll('/', '\\')]);
    for (const variant of variants) out = out.replace(new RegExp(escapeRegExp(variant), 'gi'), '~');
  }
  // Any absolute path of two or more segments (`/mnt/c/Users/…`, `/workspaces/…`); a single `/word`, such as a slash
  // command, stays.
  out = posixPaths(out);
  out = tidy(removeNames(out, usableNames(ctx.names), nameMark));
  return out.length > max ? out.slice(0, max - 1).trimEnd() + '…' : out;
}

/** A branch without a GitHub handle prefix (`handle/topic`, `handle-topic`), scrubbed like a label. Only signed-in
 *  handles are removed as prefixes: `vscode/fix` or `feature-x` keep theirs, and another of your names (the OS account)
 *  becomes `[name]` where it stands. */
/** The GitHub handles in `ctx` that can be removed from names, longest first: generic account names are words. */
export function knownHandles(ctx: ScrubContext): string[] {
  const handles = [...new Set((ctx.handles ?? []).map(h => h.trim()).filter(h => h && !GENERIC_ACCOUNTS.has(h.toLowerCase())))];
  return handles.sort((a, b) => b.length - a.length);
}

export function scrubBranch(value: string, ctx: ScrubContext): string {
  let out = value.trim();
  // Handles are known exactly, so even a short one is removed when it is the branch's first word.
  for (const name of knownHandles(ctx)) {
    out = out.replace(new RegExp(`^${escapeRegExp(name)}[/_-]`, 'i'), '');
  }
  return scrubLabel(out, ctx, MAX_BRANCH, '[name]');
}

/** Free text (a prompt, a question, your answer, an agent's message) made safe to show on this machine: links, email
 *  addresses and credentials (see `scrubSecrets`) are replaced, the home directory becomes `~` and the user's names
 *  become `[name]`. Line breaks and other paths stay, so the text reads as written. */
export function scrubText(value: string, ctx: ScrubContext): string {
  let out = scrubSecrets(value.replaceAll(/[a-z][a-z0-9+.-]{0,30}:\/\/\S+/gi, '[link]').replaceAll(/[\w.+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63}){1,10}/g, '[email]'));
  if (ctx.home && ctx.home.length > 1) {
    const home = ctx.home.replace(/[\\/]+$/, '');
    const variants = new Set([home, home.replaceAll('\\', '/'), home.replaceAll('/', '\\')]);
    for (const variant of variants) out = out.replace(new RegExp(escapeRegExp(variant), 'gi'), '~');
  }
  return removeNames(out, usableNames([...ctx.names, ...(ctx.handles ?? [])]), '[name]');
}

/** Shown when a repository or folder name is nothing but the user's name, so scrubbing left nothing. */
export const PERSONAL_REPOSITORY = 'personal repository';

/** A repository or folder name for display: scrubbed, `personal repository` when only the user's name was left out,
 *  and empty when none was logged. */
export function scrubRepository(value: string, ctx: ScrubContext): string {
  const raw = lastSegment(value.trim());
  if (!raw) return '';
  const out = scrubLabel(raw, ctx);
  return out && out !== '[path]' ? out : PERSONAL_REPOSITORY;
}

/** Short harness label for chips and filters: `GitHub Copilot App` → `Copilot App`, `Claude` → `Claude Code`. */
export function harnessLabel(harness: string): string {
  if (/^claude$/i.test(harness)) return 'Claude Code';
  return harness.replace(/^GitHub Copilot /, 'Copilot ');
}

/** The last segment of a path or `owner/name`, whichever separator it uses. Never a whole path. */
export function lastSegment(value: string): string {
  const parts = value.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? '';
}
