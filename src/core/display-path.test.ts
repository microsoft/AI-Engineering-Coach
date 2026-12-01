/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest';
import { currentWorkspaceName, displayFolderName, hideAccountName, redactHomePaths, shortenHomePath, workspaceDisplayLabels, workspaceFolderName, workspaceRootKey } from './display-path';

describe('shortenHomePath', () => {
  it('replaces the home folder in a Windows long path (the Copilot app logs these)', () => {
    expect(shortenHomePath('\\\\?\\C:\\Users\\Dev\\work\\api', 'C:\\Users\\Dev')).toBe('~\\work\\api');
    expect(shortenHomePath('\\\\?\\UNC\\box\\share\\api', 'C:\\Users\\Dev')).toBe('\\\\box\\share\\api');
  });

  it('replaces a Windows home folder with ~, ignoring case and separator style', () => {
    expect(shortenHomePath('C:\\Users\\Dev\\source\\api', 'C:\\Users\\Dev')).toBe('~\\source\\api');
    expect(shortenHomePath('c:/users/dev/source/api', 'C:\\Users\\Dev')).toBe('~/source/api');
  });

  it('replaces a POSIX home folder and the home folder itself', () => {
    expect(shortenHomePath('/home/dev/work/api', '/home/dev/')).toBe('~/work/api');
    expect(shortenHomePath('/home/dev', '/home/dev')).toBe('~');
  });

  it('only matches the home folder as a whole path prefix', () => {
    expect(shortenHomePath('/home/devops/api', '/home/dev')).toBe('/home/devops/api');
    expect(shortenHomePath('/srv/home/dev/api', '/home/dev')).toBe('/srv/home/dev/api');
    expect(shortenHomePath('/home/dev team/api', '/home/dev')).toBe('/home/dev team/api');
    expect(shortenHomePath('C:\\Users\\Dev (old)\\api', 'C:\\Users\\Dev')).toBe('C:\\Users\\Dev (old)\\api');
  });

  it('decodes file URIs before shortening', () => {
    expect(shortenHomePath('file:///c%3A/Users/Dev/my%20app', 'C:\\Users\\Dev')).toBe('~/my app');
  });

  it('leaves names and paths outside the home folder unchanged', () => {
    expect(shortenHomePath('my-api', 'C:\\Users\\Dev')).toBe('my-api');
    expect(shortenHomePath('D:\\work\\api', 'C:\\Users\\Dev')).toBe('D:\\work\\api');
  });
});

describe('redactHomePaths', () => {
  it('replaces every home folder occurrence inside free text', () => {
    const text = 'workspace 3/9: C:\\Users\\Dev\\api — reading C:/Users/Dev/api/x.json';
    expect(redactHomePaths(text, 'C:\\Users\\Dev')).toBe('workspace 3/9: ~\\api — reading ~/api/x.json');
  });

  it('does not touch longer names that start with the home folder', () => {
    expect(redactHomePaths('/home/devops/x and /home/dev/y', '/home/dev')).toBe('/home/devops/x and ~/y');
  });

  it('ignores an empty, root or bare-drive home', () => {
    expect(redactHomePaths('/a/b', '/')).toBe('/a/b');
    expect(redactHomePaths('', '/home/dev')).toBe('');
    expect(redactHomePaths('C:\\work\\api', 'C:\\')).toBe('C:\\work\\api');
    expect(shortenHomePath('C:\\work\\api', 'C:')).toBe('C:\\work\\api');
  });
});

describe('displayFolderName', () => {
  it('returns the last segment for either separator and for URIs', () => {
    expect(displayFolderName('~\\source\\my-api')).toBe('my-api');
    expect(displayFolderName('/work/my-api/')).toBe('my-api');
    expect(displayFolderName('file:///c%3A/work/my%20app')).toBe('my app');
    expect(displayFolderName('my-api')).toBe('my-api');
  });
});

describe('hideAccountName', () => {
  it('masks whole path segments equal to the account name, in any case and separator style', () => {
    expect(hideAccountName('/home/dev/api', 'Dev')).toBe('/home/…/api');
    expect(hideAccountName('vscode-remote://ssh-remote+box/home/dev', 'dev')).toBe('vscode-remote://ssh-remote+box/home/…');
    expect(hideAccountName('workspace 2/9: D:\\Users\\DEV\\api — chat 1/2', 'dev')).toBe('workspace 2/9: D:\\Users\\…\\api — chat 1/2');
  });

  it('leaves names that only contain the account name, and short account names, alone', () => {
    expect(hideAccountName('/work/devtools/dev-api', 'dev')).toBe('/work/devtools/dev-api');
    expect(hideAccountName('/home/me/api', 'me')).toBe('/home/me/api');
    expect(hideAccountName('api', 'dev')).toBe('api');
  });
});

describe('workspaceFolderName', () => {
  const home = 'C:\\Users\\Dev';

  it('names a workspace by its folder for either separator, a long path and a trailing separator', () => {
    expect(workspaceFolderName('C:\\Users\\Dev\\work\\api', home)).toBe('api');
    expect(workspaceFolderName('\\\\?\\C:\\Users\\Dev\\work\\api\\', home)).toBe('api');
    expect(workspaceFolderName('/home/dev/work/api/', '/home/dev')).toBe('api');
    expect(workspaceFolderName('D:\\src\\my app', home)).toBe('my app');
  });

  it('names the home folder ~, never by the account name', () => {
    expect(workspaceFolderName('C:\\Users\\Dev', home)).toBe('~');
    expect(workspaceFolderName('c:/users/dev/', home)).toBe('~');
    expect(workspaceFolderName('\\\\?\\C:\\Users\\Dev', home)).toBe('~');
    // A remote or WSL home has another prefix but the same account name.
    expect(workspaceFolderName('/home/dev', home)).toBe('~');
    expect(workspaceFolderName('vscode-remote://wsl+ubuntu/home/dev', home)).toBe('~');
  });

  it('keeps a folder that only starts like the home folder out of ~, and hides it as another account', () => {
    expect(workspaceFolderName('/home/dev team/api', '/home/dev')).toBe('api');
    expect(workspaceFolderName('/home/devops/api', '/home/dev')).toBe('api');
    expect(workspaceDisplayLabels([{ name: 'api', root: '/home/dev team/api' }], '/home/dev')[0].path).toBe('/home/…/api');
  });

  it('names a remote home ~ even when the account name is short', () => {
    expect(workspaceFolderName('/remote/home/al', '/home/al')).toBe('~');
    expect(workspaceDisplayLabels([{ name: 'al' }], '/home/al')[0].label).toBe('~');
  });

  it('names the open window the same way, so the Current filter matches a home-folder window', () => {
    expect(currentWorkspaceName('Dev', home)).toBe('~');
    expect(currentWorkspaceName('my-api', home)).toBe('my-api');
    expect(currentWorkspaceName('', home)).toBe('');
  });

  it('works with a drive-root home and returns nothing for a bare root', () => {
    expect(workspaceFolderName('C:\\work\\api', 'C:\\')).toBe('api');
    expect(workspaceFolderName('/', '/home/dev')).toBe('');
    expect(workspaceFolderName('', '/home/dev')).toBe('');
  });
});

describe('workspaceRootKey', () => {
  it('gives one key per folder whatever its separators, long-path form or Windows case', () => {
    expect(workspaceRootKey('\\\\?\\C:\\Users\\Dev\\api')).toBe(workspaceRootKey('c:/users/dev/api/'));
    expect(workspaceRootKey('/home/dev/Api')).not.toBe(workspaceRootKey('/home/dev/api'));
  });
});

describe('workspaceDisplayLabels', () => {
  const home = 'C:\\Users\\Dev';

  it('labels by folder name and hovers with a ~ path, never the home folder or account name', () => {
    const shown = workspaceDisplayLabels([
      { name: 'api', root: 'C:\\Users\\Dev\\work\\api' },
      { name: 'web', root: '\\\\?\\C:\\Users\\Dev\\web' },
      { name: 'tools' },
    ], home);
    expect(shown).toEqual([
      { label: 'api', path: '~\\work\\api' },
      { label: 'web', path: '~\\web' },
      { label: 'tools', path: 'tools' },
    ]);
  });

  it('adds parent folders to tell same-named folders apart instead of merging them', () => {
    const shown = workspaceDisplayLabels([
      { name: 'api', root: 'C:\\Users\\Dev\\team-a\\api' },
      { name: 'api', root: 'D:\\team-b\\api' },
      { name: 'api' },
      { name: 'web', root: 'C:\\Users\\Dev\\web' },
    ], home);
    expect(shown.map(s => s.label)).toEqual(['team-a/api', 'team-b/api', 'api', 'web']);
    expect(shown[1].path).toBe('D:\\team-b\\api');
  });

  it('goes up until labels differ, then numbers what a path cannot tell apart', () => {
    const shown = workspaceDisplayLabels([
      { name: 'api', root: '/srv/one/x/api' },
      { name: 'api', root: '/srv/two/x/api' },
      { name: 'web' },
      { name: 'web' },
    ], '/home/dev');
    expect(shown.map(s => s.label)).toEqual(['one/x/api', 'two/x/api', 'web', 'web (2)']);
  });

  it('hides the account name in remote and WSL paths, and in a parent folder shown in the label', () => {
    const shown = workspaceDisplayLabels([
      { name: 'api', root: '/home/dev/api' },
      { name: 'api', root: '\\\\wsl.localhost\\Ubuntu\\home\\dev\\src\\api' },
      { name: 'dev', root: '/home/dev' },
    ], home);
    expect(shown.map(s => s.path)).toEqual(['/home/…/api', '\\\\wsl.localhost\\Ubuntu\\home\\…\\src\\api', '/home/…']);
    expect(shown.map(s => s.label)).toEqual(['…/api', 'src/api', '~']);
    expect(JSON.stringify(shown)).not.toMatch(/dev/i);
  });
});

describe('another account\'s home folder', () => {
  const home = 'C:\\Users\\Dev';

  it('hides a remote, WSL or other user\'s account name in hover paths and labels, even when it differs from yours', () => {
    const shown = workspaceDisplayLabels([
      { name: 'api', root: '/home/alex/work/api' },
      { name: 'api', root: '\\\\wsl.localhost\\Ubuntu\\home\\alex\\api' },
      { name: 'web', root: 'vscode-remote://ssh-remote+box/home/alex/web' },
      { name: 'tools', root: 'D:\\Users\\alex\\tools' },
      { name: 'data', root: '/srv/home/alex/data' },
    ], home);
    expect(shown.map(s => s.path)).toEqual([
      '/home/…/work/api', '\\\\wsl.localhost\\Ubuntu\\home\\…\\api', 'vscode-remote://ssh-remote+box/home/…/web',
      'D:\\Users\\…\\tools', '/srv/home/alex/data',
    ]);
    expect(shown.map(s => s.label)).toEqual(['work/api', '…/api', 'web', 'tools', 'data']);
  });

  it('hides other accounts when the local account is named home', () => {
    const shown = workspaceDisplayLabels([
      { name: 'api', root: '/home/alice/api' },
      { name: 'api', root: '/srv/team/api' },
    ], '/home/home');
    expect(shown.map(s => s.path)).toEqual(['/…/…/api', '/srv/team/api']);
    expect(shown.map(s => s.label)).toEqual(['…/api', 'team/api']);
    expect(JSON.stringify(shown)).not.toContain('alice');
  });

  it('names a workspace that is another account\'s home folder ~', () => {
    expect(workspaceFolderName('/home/alex', home)).toBe('~');
    expect(workspaceFolderName('\\\\wsl.localhost\\Ubuntu\\home\\alex\\', home)).toBe('~');
    expect(workspaceFolderName('/Users/alex', home)).toBe('~');
    expect(workspaceFolderName('/home/alex/api', home)).toBe('api');
    expect(workspaceFolderName('/srv/home/alex', home)).toBe('alex');
  });
});

describe('signed-in GitHub handles', () => {
  const home = '/home/dev';
  const handles = ['octo-dev'];

  it('removes a handle that is a whole part of a folder name, as Copilot app worktree and pull request folders have it, and hides a folder named just the handle', () => {
    expect(workspaceFolderName('/repos/checkouts/api/octo-dev-brave-otter', home, handles)).toBe('brave-otter');
    expect(workspaceFolderName('/repos/Octo-Dev_api', home, handles)).toBe('api');
    expect(workspaceFolderName('/repos/octo-dev', home, handles)).toBe('…');
    expect(workspaceFolderName('/repos/octo-devtools', home, handles)).toBe('octo-devtools');
    expect(workspaceFolderName('/repos/pr-321-octo-dev-release-notes', home, handles)).toBe('pr-321-release-notes');
    expect(workspaceFolderName('/repos/feature-octo-dev', home, handles)).toBe('feature');
    expect(workspaceFolderName('/repos/octo-developer-api', home, handles)).toBe('octo-developer-api');
  });

  it('removes it from labels, hover paths and the Current filter name', () => {
    const shown = workspaceDisplayLabels([
      { name: 'octo-dev-brave-otter', root: '/home/dev/checkouts/octo-dev/octo-dev-brave-otter' },
      { name: 'api', root: '/srv/a/api' },
      { name: 'api', root: '/srv/octo-dev-b/api' },
    ], home, handles);
    expect(shown).toEqual([
      { label: 'brave-otter', path: '~/checkouts/…/brave-otter' },
      { label: 'a/api', path: '/srv/a/api' },
      { label: 'b/api', path: '/srv/b/api' },
    ]);
    expect(currentWorkspaceName('octo-dev-brave-otter', home, handles)).toBe('brave-otter');
  });

  it('numbers a label until no shown label has it, also when a folder is named like a numbered one', () => {
    expect(workspaceDisplayLabels([{ name: 'web' }, { name: 'web (2)' }, { name: 'web' }], home).map(s => s.label))
      .toEqual(['web', 'web (2)', 'web (3)']);
  });
});

describe('another account\'s home on a mounted Windows drive', () => {
  const home = '/home/dev';

  it('hides it in hover paths, also behind a WSL share or a remote URI, and on a share named Users', () => {
    const shown = workspaceDisplayLabels([
      { name: 'api', root: '/mnt/c/Users/alex/api' },
      { name: 'web', root: '\\\\wsl.localhost\\Ubuntu\\mnt\\c\\Users\\alex\\web' },
      { name: 'docs', root: 'vscode-remote://wsl+Ubuntu/mnt/c/Users/alex/docs' },
      { name: 'tools', root: '\\\\server\\Users\\alex\\tools' },
      { name: 'data', root: '/mnt/c/data' },
    ], home);
    expect(shown.map(s => s.path)).toEqual([
      '/mnt/c/Users/…/api', '\\\\wsl.localhost\\Ubuntu\\mnt\\c\\Users\\…\\web', 'vscode-remote://wsl+Ubuntu/mnt/c/Users/…/docs',
      '\\\\server\\Users\\…\\tools', '/mnt/c/data',
    ]);
    expect(JSON.stringify(shown)).not.toContain('alex');
  });

  it('names a window opened on another account\'s home as its sessions are named, from its folder', () => {
    expect(currentWorkspaceName('alex', '/home/dev', [], '/mnt/c/Users/alex')).toBe('~');
    expect(currentWorkspaceName('alex', '/home/dev', [], '/home/alex')).toBe('~');
    expect(currentWorkspaceName('Shop (Workspace)', '/home/dev')).toBe('Shop (Workspace)');
  });

  it('names a mounted home folder itself ~', () => {
    expect(workspaceFolderName('/mnt/c/Users/alex', home)).toBe('~');
    expect(workspaceFolderName('/mnt/c/Users/alex/api', home)).toBe('api');
  });
});
