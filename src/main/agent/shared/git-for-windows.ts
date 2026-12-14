import path from 'node:path';

/**
 * Where Git for Windows puts `sh.exe` and `bash.exe`. First the Git already on
 * PATH: its installer's default PATH choice adds `<root>\cmd`, which holds
 * `git.exe` and not `sh`, so a Git installed to any folder is found through its
 * `cmd` folder's sibling `bin`. Then the installer's default roots: a machine
 * install under Program Files (64- or 32-bit) and a per-user install under
 * `%LOCALAPPDATA%\Programs`. A `bin` folder holds only `sh`, `bash` and `git`.
 *
 * Never a bare `bash` lookup: `C:\Windows\System32\bash.exe` is WSL's, and it is
 * on every PATH that has WSL.
 */
export function gitForWindowsBinCandidates(
  environment: NodeJS.ProcessEnv,
  pathFolders: readonly string[],
  exists: (filePath: string) => boolean,
): string[] {
  const fromPath = pathFolders
    .filter((folder) => path.win32.basename(folder).toLowerCase() === 'cmd' && exists(path.win32.join(folder, 'git.exe')))
    .map((folder) => path.win32.join(path.win32.dirname(folder), 'bin'));
  const defaults = [environment.ProgramFiles, environment.ProgramW6432, environment['ProgramFiles(x86)']]
    .filter((root): root is string => Boolean(root))
    .map((root) => path.win32.join(root, 'Git', 'bin'));
  if (environment.LOCALAPPDATA) defaults.push(path.win32.join(environment.LOCALAPPDATA, 'Programs', 'Git', 'bin'));
  return [...fromPath, ...defaults];
}

/** The PATH variable's own spelling in an environment (`Path` on Windows), or `Path` when it has none. */
export function pathKeyOf(environment: NodeJS.ProcessEnv): string {
  return Object.keys(environment).find((key) => key.toUpperCase() === 'PATH') ?? 'Path';
}

/** A Windows PATH's folders, each unquoted: Windows accepts a quoted entry, such as "C:\Program Files\Git\cmd". */
export function windowsPathFolders(pathValue: string): string[] {
  return pathValue.split(';').map((folder) => folder.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean);
}

/** A Windows PATH value with `folder` appended last, so every command that already resolved resolves the same way. */
export function appendPathFolder(pathValue: string, folder: string): string {
  return pathValue ? `${pathValue.replace(/;+$/, '')};${folder}` : folder;
}
