/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest';
import { fileDisplayPath, rankFiles, type FileLabelInput } from './display-path';

const WIN_HOME = 'C:\\Users\\dev';
const perRequest = (files: FileLabelInput[]) => files.map(file => [file]);
const POSIX_HOME = '/home/dev';

describe('fileDisplayPath', () => {
  it('shows a file inside its workspace folder relative to it, on Windows and POSIX', () => {
    expect(fileDisplayPath('C:\\Users\\dev\\repo\\src\\app.ts', 'C:\\Users\\dev\\repo', WIN_HOME)).toBe('src/app.ts');
    expect(fileDisplayPath('c:\\USERS\\dev\\Repo\\src\\App.ts', 'C:\\Users\\dev\\repo\\', WIN_HOME)).toBe('src/App.ts');
    expect(fileDisplayPath('/home/dev/repo/src/app.ts', '/home/dev/repo', POSIX_HOME)).toBe('src/app.ts');
    expect(fileDisplayPath('/srv/repo/src/core/a.ts', '/srv/repo/', POSIX_HOME)).toBe('src/core/a.ts');
  });

  it('compares POSIX folders with their case', () => {
    expect(fileDisplayPath('/home/dev/Repo/a.ts', '/home/dev/repo', POSIX_HOME)).toBe('~/Repo/a.ts');
  });

  it('reads file URIs, VS Code URI paths and resolves . and .. segments', () => {
    expect(fileDisplayPath('file:///c%3A/Users/dev/repo/src/a.ts', 'C:\\Users\\dev\\repo', WIN_HOME)).toBe('src/a.ts');
    expect(fileDisplayPath('/c:/Users/dev/repo/src/a.ts', 'file:///c%3A/Users/dev/repo', WIN_HOME)).toBe('src/a.ts');
    expect(fileDisplayPath('C:\\Users\\dev\\repo\\src\\..\\lib\\.\\a.ts', 'C:\\Users\\dev\\repo', WIN_HOME)).toBe('lib/a.ts');
    expect(fileDisplayPath('vscode-remote://wsl+ubuntu/home/dev/repo/a.ts', 'vscode-remote://wsl+ubuntu/home/dev/repo', WIN_HOME)).toBe('a.ts');
  });

  it('reads Windows long paths, for the file and for the workspace folder', () => {
    expect(fileDisplayPath('C:\\Users\\dev\\repo\\src\\a.ts', '\\\\?\\C:\\Users\\dev\\repo', WIN_HOME)).toBe('src/a.ts');
    expect(fileDisplayPath('\\\\?\\C:\\Users\\dev\\repo\\src\\a.ts', 'C:\\Users\\dev\\repo', WIN_HOME)).toBe('src/a.ts');
    expect(fileDisplayPath('\\\\?\\C:\\Users\\dev\\notes\\a.md', undefined, WIN_HOME)).toBe('~/notes/a.md');
    expect(fileDisplayPath('\\\\?\\UNC\\server\\share\\repo\\a.ts', '\\\\server\\share\\repo', WIN_HOME)).toBe('a.ts');
  });

  it('shows a file outside its workspace from ~, and other files as they are', () => {
    expect(fileDisplayPath('C:\\Users\\dev\\notes\\todo.md', 'C:\\Users\\dev\\repo', WIN_HOME)).toBe('~/notes/todo.md');
    expect(fileDisplayPath('/home/dev/repo-old/a.ts', '/home/dev/repo', POSIX_HOME)).toBe('~/repo-old/a.ts');
    expect(fileDisplayPath('/etc/hosts', '/home/dev/repo', POSIX_HOME)).toBe('/etc/hosts');
    expect(fileDisplayPath('D:\\data\\x.csv', undefined, WIN_HOME)).toBe('D:/data/x.csv');
  });

  it('keeps a path that was logged relative to the workspace', () => {
    expect(fileDisplayPath('src/app.ts', undefined, POSIX_HOME)).toBe('src/app.ts');
    expect(fileDisplayPath('./src/./app.ts', '/home/dev/repo', POSIX_HOME)).toBe('src/app.ts');
    expect(fileDisplayPath('..\\shared\\x.ts', undefined, WIN_HOME)).toBe('../shared/x.ts');
    // Leaving the workspace folder: shown where it is.
    expect(fileDisplayPath('..\\shared\\x.ts', 'C:\\Users\\dev\\repo', WIN_HOME)).toBe('~/shared/x.ts');
  });

});

describe('fileDisplayPath privacy', () => {
  it('does not take a folder that only starts like home or the workspace for it', () => {
    expect(fileDisplayPath('/home/dev team/repo/a.ts', '/home/dev/repo', POSIX_HOME)).toBe('/home/…/repo/a.ts');
    expect(fileDisplayPath('/home/devops/a.ts', undefined, POSIX_HOME)).toBe('/home/…/a.ts');
    expect(fileDisplayPath('C:\\Users\\dev (old)\\a.ts', undefined, WIN_HOME)).toBe('C:/Users/…/a.ts');
  });

  it('shows files of a workspace opened on the home folder relative to it', () => {
    expect(fileDisplayPath('C:\\Users\\dev\\notes.md', WIN_HOME, WIN_HOME)).toBe('notes.md');
    expect(fileDisplayPath('/home/dev/.config/app.json', '/home/dev/', POSIX_HOME)).toBe('.config/app.json');
    // The workspace folder itself is not inside it.
    expect(fileDisplayPath('/home/dev', '/home/dev', POSIX_HOME)).toBe('~');
    expect(fileDisplayPath('/home/dev/repo', '/home/dev/repo', POSIX_HOME)).toBe('~/repo');
  });

  it('hides other accounts\' home folder names and the account name on other machines', () => {
    expect(fileDisplayPath('/home/alice/proj/a.ts', undefined, POSIX_HOME)).toBe('/home/…/proj/a.ts');
    expect(fileDisplayPath('/Users/alice/proj/a.ts', undefined, POSIX_HOME)).toBe('/Users/…/proj/a.ts');
    expect(fileDisplayPath('C:\\Users\\alice\\proj\\a.ts', undefined, WIN_HOME)).toBe('C:/Users/…/proj/a.ts');
    expect(fileDisplayPath('vscode-remote://ssh-remote+box/home/alice/a.ts', undefined, WIN_HOME))
      .toBe('vscode-remote://ssh-remote+box/home/…/a.ts');
    // The same account on a remote or WSL home, and as a folder elsewhere.
    expect(fileDisplayPath('/home/dev/proj/a.ts', undefined, WIN_HOME)).toBe('/home/…/proj/a.ts');
    expect(fileDisplayPath('D:\\backup\\dev\\a.ts', undefined, WIN_HOME)).toBe('D:/backup/…/a.ts');
  });

  it('hides other accounts in a WSL mount of a Windows drive and on a share named Users', () => {
    expect(fileDisplayPath('/mnt/c/Users/alice/proj/a.ts', undefined, POSIX_HOME)).toBe('/mnt/c/Users/…/proj/a.ts');
    expect(fileDisplayPath('\\\\server\\Users\\alice\\proj\\a.ts', undefined, WIN_HOME)).toBe('//server/Users/…/proj/a.ts');
    expect(fileDisplayPath('\\\\wsl.localhost\\Ubuntu\\home\\alice\\a.ts', undefined, WIN_HOME)).toBe('//wsl.localhost/Ubuntu/home/…/a.ts');
  });

});

describe('fileDisplayPath across folders and machines', () => {
  it('hides other accounts below a workspace opened above the home folders', () => {
    expect(fileDisplayPath('/Users/alice/proj/a.ts', '/Users', '/Users/dev')).toBe('…/proj/a.ts');
    expect(fileDisplayPath('/home/bob/a.ts', '/home', POSIX_HOME)).toBe('…/a.ts');
    expect(fileDisplayPath('/mnt/c/Users/alice/a.ts', '/mnt/c', POSIX_HOME)).toBe('Users/…/a.ts');
    expect(fileDisplayPath('C:\\Users\\alice\\a.ts', 'C:\\', WIN_HOME)).toBe('Users/…/a.ts');
    expect(fileDisplayPath('/home/dev/a.ts', '/', POSIX_HOME)).toBe('~/a.ts');
  });

  it('hides other accounts in a mounted Windows home reached through WSL or a remote URI', () => {
    expect(fileDisplayPath('file://wsl.localhost/Ubuntu/mnt/c/Users/alice/notes.md', undefined, WIN_HOME)).toBe('//wsl.localhost/Ubuntu/mnt/c/Users/…/notes.md');
    expect(fileDisplayPath('vscode-remote://wsl+Ubuntu/mnt/c/Users/alice/notes.md', undefined, WIN_HOME)).toBe('vscode-remote://wsl+ubuntu/mnt/c/Users/…/notes.md');
  });

  it('hides other accounts on a remote Windows drive and on a WSL path without its host', () => {
    expect(fileDisplayPath('vscode-remote://ssh-remote+box/c:/Users/alice/a.ts', undefined, WIN_HOME)).toBe('vscode-remote://ssh-remote+box/c:/Users/…/a.ts');
    expect(fileDisplayPath('/wsl.localhost/Ubuntu/home/alice/a.ts', undefined, WIN_HOME)).toBe('/wsl.localhost/Ubuntu/home/…/a.ts');
    expect(fileDisplayPath('file:///wsl$/Ubuntu/mnt/c/Users/alice/a.ts', undefined, WIN_HOME)).toBe('/wsl$/Ubuntu/mnt/c/Users/…/a.ts');
  });

  it('hides other accounts when the local account is named home', () => {
    // The account name hides the home folder too.
    expect(fileDisplayPath('/home/alice/project/a.ts', undefined, '/home/home')).toBe('/…/…/project/a.ts');
    expect(fileDisplayPath('/home/alice/project/a.ts', '/home', '/home/home')).toBe('…/project/a.ts');
  });

  it('reads remote URIs decoded, so encoded names are hidden and folders match', () => {
    expect(fileDisplayPath('vscode-remote://ssh-remote%2Bbox/home/al%69ce/a.ts', undefined, WIN_HOME)).toBe('vscode-remote://ssh-remote+box/home/…/a.ts');
    expect(fileDisplayPath('vscode-remote://WSL%2BUbuntu/home/dev/repo/./src/../src/a.ts', 'vscode-remote://wsl+ubuntu/home/dev/repo', WIN_HOME)).toBe('src/a.ts');
  });

  it('does not climb above a share, as Windows does not', () => {
    expect(fileDisplayPath('../a.ts', '\\\\server\\share', WIN_HOME)).toBe('a.ts');
    expect(fileDisplayPath('\\\\server\\share\\..\\..\\b.ts', undefined, WIN_HOME)).toBe('//server/share/b.ts');
  });

  it('keeps the host of a file URI, so it matches its UNC workspace folder', () => {
    const root = '\\\\wsl.localhost\\Ubuntu\\home\\alice\\repo';
    expect(fileDisplayPath('file://wsl.localhost/Ubuntu/home/alice/repo/src/a.ts', root, WIN_HOME)).toBe('src/a.ts');
    expect(fileDisplayPath('file://wsl.localhost/Ubuntu/home/alice/x.ts', undefined, WIN_HOME)).toBe('//wsl.localhost/Ubuntu/home/…/x.ts');
    expect(fileDisplayPath('file://localhost/home/dev/repo/a.ts', '/home/dev/repo', POSIX_HOME)).toBe('a.ts');
  });

  it('never shows the home path or the account name', () => {
    const cases: [string, string | undefined, string][] = [
      ['C:\\Users\\dev\\repo\\a.ts', undefined, WIN_HOME], ['c:/users/dev/a.ts', 'D:\\other', WIN_HOME],
      ['file:///C:/Users/dev/a%20b.ts', undefined, WIN_HOME], ['\\\\?\\c:\\users\\dev\\x', undefined, WIN_HOME],
      ['/home/dev/a.ts', '/srv', POSIX_HOME], ['/mnt/c/Users/dev/a.ts', undefined, POSIX_HOME],
    ];
    for (const [file, root, home] of cases) {
      const shown = fileDisplayPath(file, root, home);
      expect(shown.toLowerCase()).not.toContain('/dev');
      expect(shown.toLowerCase()).not.toContain('users/dev');
    }
  });
});

describe('rankFiles', () => {
  it('counts a file once whether it was logged relative, absolute or as a URI', () => {
    expect(rankFiles(perRequest([
      { file: 'src/a.ts', root: '/srv/api', workspace: 'api' },
      { file: '/srv/api/src/a.ts', root: '/srv/api', workspace: 'api' },
      { file: 'file:///srv/api/src/a.ts', root: '/srv/api', workspace: 'api' },
      { file: '/srv/api/src/b.ts', root: '/srv/api', workspace: 'api' },
    ]), 5, POSIX_HOME)).toEqual([{ label: 'src/a.ts', count: 3 }, { label: 'src/b.ts', count: 1 }]);
  });

  it('keeps the most frequent files, in order, up to the limit', () => {
    const files = ['a', 'b', 'b', 'c', 'c', 'c'].map(name => ({ file: `/srv/api/${name}.ts`, root: '/srv/api', workspace: 'api' }));
    expect(rankFiles(perRequest(files), 2, POSIX_HOME)).toEqual([{ label: 'c.ts', count: 3 }, { label: 'b.ts', count: 2 }]);
  });

  it('tells same-named files apart by their relative path', () => {
    expect(rankFiles(perRequest([
      { file: 'C:\\Users\\dev\\api\\src\\a\\index.ts', root: 'C:\\Users\\dev\\api', workspace: 'api' },
      { file: 'C:\\Users\\dev\\api\\src\\b\\index.ts', root: 'C:\\Users\\dev\\api', workspace: 'api' },
    ]), 5, WIN_HOME).map(f => f.label)).toEqual(['src/a/index.ts', 'src/b/index.ts']);
  });

  it('adds the workspace name when files of different workspaces share a relative path', () => {
    expect(rankFiles(perRequest([
      { file: '/home/dev/api/src/app.ts', root: '/home/dev/api', workspace: 'api' },
      { file: '/home/dev/web/src/app.ts', root: '/home/dev/web', workspace: 'web' },
      { file: '/home/dev/web/src/web.ts', root: '/home/dev/web', workspace: 'web' },
    ]), 5, POSIX_HOME).map(f => f.label)).toEqual(['api/src/app.ts', 'web/src/app.ts', 'src/web.ts']);
  });

  it('shows a workspace named by its path or the account name without either', () => {
    expect(rankFiles(perRequest([
      { file: 'src/app.ts', workspace: 'C:\\Users\\dev\\api' },
      { file: 'src/app.ts', workspace: 'dev' },
    ]), 5, WIN_HOME).map(f => f.label)).toEqual(['api/src/app.ts', '…/src/app.ts']);
  });

});

describe('rankFiles counting', () => {
  it('counts one remote file once however its URI is spelled', () => {
    expect(rankFiles(perRequest([
      { file: 'vscode-remote://ssh-remote%2Bbox/srv/repo/a.ts' }, { file: 'VSCODE-REMOTE://ssh-remote+BOX/srv/repo/./a.ts' },
    ]), 5, WIN_HOME)).toEqual([{ label: 'vscode-remote://ssh-remote+box/srv/repo/a.ts', count: 2 }]);
  });

  it('keeps the case of files on a WSL share, which is case-sensitive', () => {
    expect(rankFiles(perRequest([
      { file: '\\\\wsl.localhost\\Ubuntu\\srv\\repo\\Foo.ts' }, { file: '\\\\WSL.LOCALHOST\\ubuntu\\srv\\repo\\Foo.ts' },
      { file: '\\\\wsl.localhost\\Ubuntu\\srv\\repo\\foo.ts' }, { file: '\\\\server\\Share\\A.ts' }, { file: '\\\\SERVER\\share\\a.ts' },
    ]), 5, WIN_HOME)).toEqual([
      { label: '//wsl.localhost/Ubuntu/srv/repo/Foo.ts', count: 2 }, { label: '//server/Share/A.ts', count: 2 },
      { label: '//wsl.localhost/Ubuntu/srv/repo/foo.ts', count: 1 },
    ]);
  });

  it('names clashing files by their workspace folder, without another account\'s name', () => {
    expect(rankFiles(perRequest([
      { file: '/home/alice/src/app.ts', root: '/home/alice', workspace: 'alice' },
      { file: '/home/bob/src/app.ts', root: '/home/bob', workspace: 'bob' },
    ]), 5, WIN_HOME).map(f => f.label)).toEqual(['…/src/app.ts', '…/src/app.ts (2)']);
  });

  it('counts a file once when another workspace references it, and labels it inside its own', () => {
    expect(rankFiles(perRequest([
      { file: '/home/dev/web/notes.md', root: '/home/dev/api', workspace: 'api' },
      { file: 'notes.md', root: '/home/dev/web', workspace: 'web' },
      { file: 'C:\\wt\\one\\src\\a.ts', root: '\\\\?\\C:\\wt\\one', workspace: 'one' },
      { file: 'c:\\WT\\one\\SRC\\a.ts', root: 'D:\\other', workspace: 'other' },
    ]), 5, POSIX_HOME)).toEqual([{ label: 'notes.md', count: 2 }, { label: 'src/a.ts', count: 2 }]);
  });

  it('counts a file once per request, however often the request logs it', () => {
    expect(rankFiles([[
      { file: '/c:/repo/src/a.ts', root: 'C:\\repo', workspace: 'repo' },
      { file: 'C:\\repo\\src\\a.ts', root: 'C:\\repo', workspace: 'repo' },
      { file: 'src/a.ts', root: 'C:\\repo', workspace: 'repo' },
    ], [{ file: 'file:///C:/repo/src/a.ts', root: 'C:\\repo', workspace: 'repo' }]], 5, WIN_HOME)).toEqual([{ label: 'src/a.ts', count: 2 }]);
  });

  it('numbers clashing labels past a file that is already named like a number', () => {
    const named = { file: 'api/src/a.ts (2)' };
    expect(rankFiles(perRequest([
      named, named, { file: '/a/api/src/a.ts', root: '/a/api', workspace: 'api' }, { file: '/b/api/src/a.ts', root: '/b/api', workspace: 'api' },
    ]), 5, POSIX_HOME).map(f => f.label)).toEqual(['api/src/a.ts (2)', 'api/src/a.ts', 'api/src/a.ts (3)']);
  });

  it('numbers files whose labels are still equal once names are hidden', () => {
    expect(rankFiles(perRequest([
      { file: '/home/alice/x.ts' }, { file: '/home/bob/x.ts' },
    ]), 5, POSIX_HOME).map(f => f.label)).toEqual(['/home/…/x.ts', '/home/…/x.ts (2)']);
  });
});
