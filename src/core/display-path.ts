/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/* Display forms of local paths for the loading screen. The screen is often shared or captured,
 * so it shows `~` instead of the home folder (which usually contains the user name) and leads
 * with the folder name. Full paths stay in the output channel. Pure string code: no Node
 * imports, so the webview and tests can use it too. */

function normalizeSeparators(p: string): string {
  return p.replaceAll('\\', '/');
}

/** `\\?\C:\x` → `C:\x` and `\\?\UNC\server\share` → `\\server\share`: Windows long-path forms,
 *  which the Copilot app logs as a session's folder. */
function stripLongPathPrefix(p: string): string {
  if (/^[\\/]{2}\?[\\/]UNC[\\/]/i.test(p)) return `${p[0]}${p[0]}${p.slice(8)}`;
  return /^[\\/]{2}\?[\\/]/.test(p) ? p.slice(4) : p;
}

function decodeFileUri(p: string): string {
  p = stripLongPathPrefix(p);
  if (!/^file:\/\//i.test(p)) return p;
  let rest = p.replace(/^file:\/\//i, '');
  try { rest = decodeURIComponent(rest); } catch { /* keep the raw text */ }
  // file:///c:/Users/... → c:/Users/...
  if (/^\/[A-Za-z]:/.test(rest)) rest = rest.slice(1);
  return rest;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** A pattern matching `home` with either separator, case-insensitively, as a whole path prefix
 *  (followed by a separator, a quote, whitespace or the end), so `/home/ann` never matches
 *  inside `/home/anna`. */
function homePattern(home: string): RegExp | null {
  const trimmed = normalizeSeparators(home).replace(/\/+$/, '');
  // An empty, root or bare-drive home would match every path on the disk.
  if (trimmed.length < 2 || /^[A-Za-z]:$/.test(trimmed)) return null;
  const parts = trimmed.split('/').map(escapeRegExp);
  return new RegExp(`${parts.join('[\\\\/]')}(?=[\\\\/]|$|[\\s'"),;:])`, 'gi');
}

/** `path` with the home folder replaced by `~`, file URIs decoded. Other paths keep their form. */
export function shortenHomePath(p: string, home: string): string {
  const decoded = decodeFileUri(p);
  const pattern = homePattern(home);
  if (!pattern) return decoded;
  pattern.lastIndex = 0;
  const match = pattern.exec(decoded);
  if (!match || match.index !== 0) return decoded;
  // A whole path: the home folder must end at a separator or the end, so `/home/dev team`
  // is not under `/home/dev`.
  const rest = decoded.slice(match[0].length);
  if (rest !== '' && rest[0] !== '/' && rest[0] !== '\\') return decoded;
  return `~${rest}`;
}

/** Every occurrence of the home folder in free text replaced by `~` (progress details can embed
 *  a path anywhere). */
export function redactHomePaths(text: string, home: string): string {
  const pattern = homePattern(home);
  if (!pattern || !text) return text;
  return text.replace(pattern, '~');
}

/** The last non-empty segment of a path or URI, for the folder name shown on screen. */
export function displayFolderName(p: string): string {
  const parts = normalizeSeparators(decodeFileUri(p)).split('/').filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : p;
}

/**
 * Path segments equal to the account name (the home folder's name) replaced by `…`. Catches
 * what `~` can't: a home folder on a remote host, or a short (8.3) form of the local one. Only
 * whole segments, so `devtools` or `dev-api` stay as they are; account names under 3 characters
 * are left alone, since they match too many real folder names.
 */
export function hideAccountName(text: string, account: string): string {
  if (account.length < 3 || !text) return text;
  const pattern = new RegExp(`(?<=^|[\\\\/])${escapeRegExp(account)}(?=[\\\\/]|$|[\\s'"),;:])`, 'gi');
  return text.replace(pattern, '…');
}

/** The account name: the home folder's own name. */
function accountName(home: string): string {
  return normalizeSeparators(home).replace(/\/+$/, '').split('/').pop() ?? '';
}

/** Where another account's home folder name sits in `p` (a remote, WSL or other user's home, which `~` doesn't
 *  cover): the segment after `home` or `Users` at the root of a path, a drive, a UNC share or a URI's host. */
function otherHomeAccount(p: string): { start: number; end: number } | null {
  const match = /^(?:[a-z][\w+.-]*:\/\/[^\\/]*|[\\/]{2}[^\\/?]+[\\/][^\\/]+|[A-Za-z]:)?[\\/](?:home|Users)[\\/]([^\\/]+)(?=[\\/]|$)/i.exec(p);
  if (!match) return null;
  const end = match.index + match[0].length;
  return { start: end - match[1].length, end };
}

/** `p` with another account's home folder name replaced by `…`. */
function hideOtherHomeAccount(p: string): string {
  const at = otherHomeAccount(p);
  return at ? `${p.slice(0, at.start)}…${p.slice(at.end)}` : p;
}

/* ---- File lists: Patterns' Hot files, Context Health's Top Referenced Files ---- */

/** A file a session logged: `root` is the session's workspace folder when logged, `workspace` its workspace name. */
export interface FileLabelInput {
  file: string;
  root?: string;
  workspace?: string;
}

/** A URI other than a file URI; a scheme of two or more characters, so `C:/` is a drive. */
const REMOTE_URI = /^[a-z][\w+.-]+:\/\//i;

interface LocatedFile {
  /** One key per file: its absolute path when known, else its workspace and the path as logged. */
  key: string;
  /** The path inside the session's workspace folder, or the path as logged when it was logged relative. */
  relative?: string;
  path: string;
  /** The session's workspace folder, normalized. */
  root?: string;
  workspace?: string;
}

/** `file://server/share/a` → `//server/share/a`, `file://localhost/a` → `/a`: a file URI's host is part of its path. */
function fileUriHost(p: string): string {
  const match = /^file:\/\/([^/\\]+)([/\\].*)?$/i.exec(p);
  if (!match) return p;
  let rest = match[2] ?? '/';
  try { rest = decodeURIComponent(rest); } catch { /* keep the raw text */ }
  return match[1].toLowerCase() === 'localhost' ? rest : `//${match[1]}${rest}`;
}

/** A remote URI (a remote's files) with its scheme and host in lower case and its path decoded and resolved. */
function normalizeRemoteUri(s: string): string {
  const [, scheme, authority, rest] = /^([a-z][\w+.-]+):\/\/([^/]*)(.*)$/i.exec(s) ?? ['', '', '', s];
  const decode = (v: string) => { try { return decodeURIComponent(v); } catch { return v; } };
  return `${scheme.toLowerCase()}://${decode(authority).toLowerCase()}${resolveSegments(decode(rest) || '/')}`;
}

/** `p` with `/` separators; long-path, file-URI and `/C:/` forms decoded; `.`, `..` and repeated separators resolved. */
function normalizeFilePath(p: string): string {
  let s = normalizeSeparators(decodeFileUri(fileUriHost(p.trim())));
  if (REMOTE_URI.test(s)) return normalizeRemoteUri(s);
  // VS Code logs a Windows file's URI path: /c:/repo/a.ts
  if (/^\/[A-Za-z]:(?:\/|$)/.test(s)) s = s.slice(1);
  return resolveSegments(s);
}

/** `.`, `..` and repeated separators resolved in a `/`-separated path; `..` above an absolute path's root is dropped. */
function resolveSegments(s: string): string {
  const lead = s.startsWith('//') ? '//' : s.startsWith('/') ? '/' : '';
  const absolute = lead !== '' || /^[A-Za-z]:/.test(s);
  // `..` can't leave a drive (`C:`) or a share (`//server/share`).
  const floor = lead === '//' ? 2 : /^[A-Za-z]:/.test(s) ? 1 : 0;
  const segments: string[] = [];
  for (const segment of s.slice(lead.length).split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (segments.length > floor && segments.at(-1) !== '..') { segments.pop(); continue; }
      if (absolute) continue;
    }
    segments.push(segment);
  }
  return lead + segments.join('/');
}

function isAbsolutePath(p: string): boolean {
  return p.startsWith('/') || /^[A-Za-z]:/.test(p) || REMOTE_URI.test(p);
}

/** Windows paths (on a drive or a share) compare without case. A WSL share holds a Linux file system: only its host
 *  and distribution do. */
function caseKey(p: string): string {
  const wsl = /^\/\/(?:wsl\.localhost|wsl\$)\/[^/]+/i.exec(p);
  if (wsl) return wsl[0].toLowerCase() + p.slice(wsl[0].length);
  return /^(?:[A-Za-z]:|\/\/)/.test(p) ? p.toLowerCase() : p;
}

/** `file` inside the folder `root` (both normalized, absolute), relative to it; undefined outside it or for the folder
 *  itself. A whole-segment match, so `/home/dev team/a.ts` is not inside `/home/dev`. */
function relativeTo(file: string, root: string): string | undefined {
  const folder = caseKey(root).replace(/\/+$/, '');
  if (folder === '' || !caseKey(file).startsWith(`${folder}/`)) return undefined;
  return file.slice(folder.length + 1) || undefined;
}

function locateFile(entry: FileLabelInput): LocatedFile {
  const logged = normalizeFilePath(entry.file);
  const root = entry.root ? normalizeFilePath(entry.root) : '';
  const { workspace } = entry;
  // Logged relative, with no folder to resolve it against: the workspace and the path name it.
  if (!isAbsolutePath(logged) && !isAbsolutePath(root)) return { key: `${workspace ?? ''}\0${logged}`, relative: logged, path: logged, workspace };
  if (!isAbsolutePath(root)) return { key: caseKey(logged), path: logged, workspace };
  const path = isAbsolutePath(logged) ? logged : normalizeFilePath(`${root}/${logged}`);
  return { key: caseKey(path), relative: relativeTo(path, root), path, root, workspace };
}

/** Another account's home folder where `hideOtherHomeAccount` doesn't look: in a WSL mount of a Windows drive (`/mnt/c`,
 *  also behind a WSL share or a remote URI), on a WSL path without its host (`/wsl.localhost/Ubuntu`), on a share named
 *  `home` or `Users` (`//server`) and on a remote's Windows drive (`vscode-remote://box/c:`). */
const OTHER_HOME_ELSEWHERE = /^((?:(?:[a-z][\w+.-]*:\/\/[^/]*|\/\/[^/]+\/[^/]+|\/wsl(?:\.localhost|\$)\/[^/]+)?\/mnt\/[a-z]|\/wsl(?:\.localhost|\$)\/[^/]+|\/\/[^/]+|[a-z][\w+.-]*:\/\/[^/]*\/[a-z]:)\/(?:home|Users)\/)[^/]+(?=\/|$)/i;

/** `p` with the account of another home folder at one of those places as `…` (`/mnt/c/Users/…`). */
function hideMountedHomeAccount(p: string): string {
  return p.replace(OTHER_HOME_ELSEWHERE, '$1…');
}

/** `p` with other accounts' home folder names and the account name as `…`; each replaces one whole segment. Home
 *  folders first: an account named `home` would otherwise hide the `/home/` they are found by. */
function hideAccounts(p: string, home: string): string {
  return hideAccountName(hideMountedHomeAccount(hideOtherHomeAccount(p)), accountName(home));
}

function fileLabel(file: LocatedFile, home: string): string {
  if (file.relative === undefined) return hideAccounts(normalizeSeparators(shortenHomePath(file.path, home)), home);
  if (file.root === undefined) return hideAccountName(file.relative, accountName(home));
  // Hide accounts in the whole path, so a workspace opened above the home folders (`/home`) doesn't show them.
  return hideAccounts(file.path, home).split('/').slice(-file.relative.split('/').length).join('/');
}

/**
 * How a file is shown in a file list: inside its workspace folder by its path relative to that folder (`src/app.ts`),
 * elsewhere from `~` for the home folder, with the account name and other accounts' home folder names hidden (`…`),
 * so neither the home path nor a user name reaches the screen.
 */
export function fileDisplayPath(file: string, root: string | undefined, home: string): string {
  return fileLabel(locateFile({ file, root }), home);
}

/**
 * The `limit` files the most requests logged, labelled by `fileDisplayPath`. `requests` holds each request's files. A
 * file counts once per request however it was logged (relative or absolute, `\\?\\` or a file URI), and once whichever
 * workspace logged it; it is labelled inside a workspace folder when one of its sessions had it there. Different files
 * whose labels would be equal get their workspace's name in front (`api/src/app.ts`), then a number.
 */
export function rankFiles(requests: Iterable<readonly FileLabelInput[]>, limit: number, home: string): { label: string; count: number }[] {
  const counts = new Map<string, { file: LocatedFile; count: number }>();
  for (const files of requests) {
    const seen = new Set<string>();
    for (const entry of files) {
      const file = locateFile(entry);
      if (seen.has(file.key)) continue;
      seen.add(file.key);
      const found = counts.get(file.key);
      if (!found) counts.set(file.key, { file, count: 1 });
      else {
        found.count++;
        if (found.file.relative === undefined && file.relative !== undefined) found.file = file;
      }
    }
  }
  const top = [...counts.values()].sort((a, b) => b.count - a.count).slice(0, limit);
  const plain = top.map(t => fileLabel(t.file, home));
  const labels = plain.map((label, i) => {
    const { file } = top[i];
    const shared = plain.some((other, j) => j !== i && other === label);
    // The workspace folder's name, read from the folder when known, so another account's home shows as `…`.
    const folder = file.root ?? file.workspace;
    if (!shared || file.relative === undefined || !folder) return label;
    return `${displayFolderName(fileLabel(locateFile({ file: folder }), home))}/${label}`;
  });
  // Number a label until no other shown label has it, so even a file named like `x (2)` can't clash.
  const taken = new Set<string>();
  return labels.map((label, i) => {
    let shown = label;
    for (let n = 2; taken.has(shown); n++) shown = `${label} (${n})`;
    taken.add(shown);
    return { label: shown, count: top[i].count };
  });
}
