/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/* Display forms of local paths for the loading screen, workspace names and labels. The screen is
 * often shared or captured, so it shows `~` instead of the home folder (which usually contains
 * the user name) and leads with the folder name. Full paths stay in the output channel. Pure
 * string code: no Node imports, so the webview and tests can use it too. */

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
 *  cover): the segment after `home` or `Users` at the root of a path, a drive, a UNC share or a URI's host; or, as in
 *  the file lists, in a WSL mount of a Windows drive (`/mnt/c/Users/x`, also behind a WSL share or a remote URI), on a
 *  WSL path without its host, on a share named `home` or `Users`, or on a remote's Windows drive. */
function otherHomeAccount(p: string): { start: number; end: number } | null {
  const match = /^(?:[a-z][\w+.-]*:\/\/[^\\/]*|[\\/]{2}[^\\/?]+[\\/][^\\/]+|[A-Za-z]:)?[\\/](?:home|Users)[\\/]([^\\/]+)(?=[\\/]|$)/i.exec(p)
    ?? /^(?:(?:[a-z][\w+.-]*:\/\/[^\\/]*|[\\/]{2}[^\\/]+[\\/][^\\/]+|[\\/]wsl(?:\.localhost|\$)[\\/][^\\/]+)?[\\/]mnt[\\/][a-z]|[\\/]wsl(?:\.localhost|\$)[\\/][^\\/]+|[\\/]{2}[^\\/?]+|[a-z][\w+.-]*:\/\/[^\\/]*[\\/][a-z]:)[\\/](?:home|Users)[\\/]([^\\/]+)(?=[\\/]|$)/i.exec(p);
  if (!match) return null;
  const end = match.index + match[0].length;
  return { start: end - match[1].length, end };
}

/** `p` with another account's home folder name replaced by `…`. */
function hideOtherHomeAccount(p: string): string {
  const at = otherHomeAccount(p);
  return at ? `${p.slice(0, at.start)}…${p.slice(at.end)}` : p;
}

/** A folder name equal to the account name is a home folder (local or remote): shown as `~`. An exact match, so
 *  unlike `hideAccountName` even a short account name is hidden. */
function hideHomeName(name: string, account: string): string {
  return account !== '' && name.toLowerCase() === account.toLowerCase() ? '~' : name;
}

/** One folder name without a GitHub handle the user signed in with (`handles`, longest first). Handles are known
 *  exactly, so one is removed wherever it is a whole `-`/`_`-separated part of the name: the Copilot app names a
 *  worktree `<handle>-<words>` (→ `<words>`) and a pull request's `pr-<n>-<handle>-<words>` (→ `pr-<n>-<words>`). A
 *  folder named just the handle is `…`. */
function hideHandle(name: string, handles: readonly string[]): string {
  let out = name;
  for (const handle of handles) {
    if (out.toLowerCase() === handle.toLowerCase()) return '…';
    out = out.replace(new RegExp(`(?<=^|[-_])${escapeRegExp(handle)}(?:[-_]|$)`, 'gi'), '');
  }
  if (out === name) return name;
  return out.replaceAll(/^[-_]+|[-_]+$/g, '') || '…';
}

/** Every folder name in `p` without a signed-in GitHub handle (see `hideHandle`). */
function hideHandles(p: string, handles: readonly string[]): string {
  if (handles.length === 0) return p;
  return p.split(/([\\/])/).map(part => (part === '/' || part === '\\' ? part : hideHandle(part, handles))).join('');
}

/**
 * The name a workspace is shown and grouped by: its folder's name, for either separator and
 * Windows long paths, or `~` for the home folder (or a folder named after the account, as a
 * remote home is), so neither the path nor the user name reaches the screen. A signed-in GitHub
 * handle (`handles`, longest first) is removed from it (see `hideHandle`). '' when `root` has no
 * folder name (empty or a bare root).
 */
export function workspaceFolderName(root: string, home: string, handles: readonly string[] = []): string {
  const shown = shortenHomePath(root.trim(), home).replace(/[\\/]+$/, '');
  if (shown === '~' || otherHomeAccount(shown)?.end === shown.length) return '~';
  return hideHandle(hideHomeName(displayFolderName(shown), accountName(home)), handles);
}

/** The open window's name in the form sessions are named by, so the Current workspace filter still finds a window
 *  opened on the home folder (its name, the account name, becomes `~`) or on a folder named with a GitHub handle. When
 *  the window has one folder, `root`, it is named from that folder exactly as its sessions are (another account's
 *  home is `~` too); the window name is the fallback, for a multi-root workspace. */
export function currentWorkspaceName(windowName: string, home: string, handles: readonly string[] = [], root?: string): string {
  const fromRoot = root ? workspaceFolderName(root, home, handles) : '';
  if (fromRoot) return fromRoot;
  return windowName ? hideHandle(hideHomeName(windowName, accountName(home)), handles) : '';
}

/** One comparable key per folder: separators, long-path forms, trailing separators and, for
 *  Windows paths, case don't matter. */
export function workspaceRootKey(root: string): string {
  const p = normalizeSeparators(decodeFileUri(root.trim())).replace(/\/+$/, '');
  return /^[A-Za-z]:/.test(p) || p.startsWith('//') ? p.toLowerCase() : p;
}

/** A workspace as a chart shows it: `name` from the session, `root` its folder when logged. */
export interface WorkspaceLabelInput {
  name: string;
  root?: string;
}

/**
 * Labels and hover paths for a list of workspaces. A label is the folder name; workspaces that
 * share one get parent folders added until they differ (`team-a/api`, `team-b/api`), then a
 * number. The hover path is the folder with the home folder as `~` and the account name and
 * signed-in GitHub handles hidden, or the label when no folder was logged.
 */
export function workspaceDisplayLabels(entries: readonly WorkspaceLabelInput[], home: string, handles: readonly string[] = []): { label: string; path: string }[] {
  const account = accountName(home);
  // Other accounts' home folders first: an account named `home` would otherwise hide the `/home/` they are found by.
  const paths = entries.map(e => e.root ? hideHandles(hideAccountName(hideOtherHomeAccount(shortenHomePath(e.root.trim(), home)), account), handles).replace(/[\\/]+$/, '') : '');
  const segments = paths.map(p => normalizeSeparators(p).split('/').filter(Boolean));
  const labels = entries.map(e => hideHandle(hideHomeName(e.name, account), handles));
  const groups = new Map<string, number[]>();
  for (const [i, label] of labels.entries()) groups.set(label, [...(groups.get(label) ?? []), i]);
  for (const group of groups.values()) {
    let pending = group;
    for (let depth = 2; pending.length > 1; depth++) {
      let grew = false;
      for (const i of pending) {
        if (segments[i].length < depth) continue;
        labels[i] = segments[i].slice(-depth).join('/');
        grew = true;
      }
      if (!grew) break;
      pending = group.filter(i => group.some(j => j !== i && labels[j] === labels[i]));
    }
  }
  // Number a label until no other shown label has it, so even a folder named like `web (2)` can't clash.
  const taken = new Set<string>();
  return labels.map((label, i) => {
    let shown = label;
    for (let n = 2; taken.has(shown); n++) shown = `${label} (${n})`;
    taken.add(shown);
    return { label: shown, path: paths[i] || shown };
  });
}
