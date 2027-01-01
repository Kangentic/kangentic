/**
 * Unit tests for src/main/agent/shared/npm-shim-target.ts: the parser that
 * reads the launched script out of an npm cmd-shim, so AgentDetector can skip
 * a shim whose target is gone without spending a version probe on it, and the
 * resolver that says what a `.cmd` shim or wrapper starts, so a launch too long
 * for cmd can start it directly, or why it cannot (`directLaunchOfBatchShim`,
 * `batchShimGiveUpDetailOf`).
 *
 * Pure: nothing here touches the disk. The fake shim directory is derived
 * from os.tmpdir() only so path.dirname / path.join behave the same on the
 * Windows dev machine and the Linux CI runner.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import {
  isNpmShimCandidate,
  parseNpmShimTarget,
  npmShimTargetPath,
  missingNpmShimTarget,
  directLaunchOfBatchShim,
  batchShimGiveUpOf,
  batchShimGiveUpDetailOf,
  batchShimProgramsOf,
  batchShimShapeOf,
  MAX_SHIM_HOPS,
} from '../../src/main/agent/shared/npm-shim-target';
import {
  npmCmdShim,
  npmDirectCmdShim,
  legacyNpmCmdShim,
  minimalCmdShim,
  npmPs1Shim,
  npmShShim,
  pnpmCmdShim,
  pnpmPs1CmdShim,
  pnpm12NonAsciiPs1CmdShim,
  powerShellTrampolineCmdShim,
  scoopPs1CmdShim,
} from '../fixtures/npm-shim-fixtures';

const CMD_TARGET = 'node_modules\\@google\\gemini-cli\\bundle\\gemini.js';
const PS1_TARGET = 'node_modules/@google/gemini-cli/bundle/gemini.js';

describe('directLaunchOfBatchShim', () => {
  const directory = path.join(os.tmpdir(), 'shims');
  const shimPath = path.join(directory, 'gemini.cmd');
  const target = path.join(directory, 'node_modules', '@google', 'gemini-cli', 'bundle', 'gemini.js');
  const siblingNode = path.join(directory, 'node.exe');

  /** A fake disk: the files named are the only ones on it, with any path in `alsoOnDisk`. */
  function fakeDisk(
    files: Record<string, string>,
    alsoOnDisk: string[] = [],
  ): { readFile: (candidate: string) => string; fileExists: (candidate: string) => boolean } {
    return {
      readFile: (candidate) => {
        const content = files[candidate];
        if (content === undefined) throw new Error('ENOENT');
        return content;
      },
      fileExists: (candidate) => candidate in files || alsoOnDisk.includes(candidate),
    };
  }

  it('runs a Node script with the bare node the shim falls back to', () => {
    const launch = directLaunchOfBatchShim(shimPath, {
      readFile: () => npmCmdShim(CMD_TARGET),
      fileExists: (candidate) => candidate === target,
    });
    expect(launch).toEqual({ program: 'node', script: target });
  });

  it('prefers the node.exe beside the shim, as the shim does', () => {
    const launch = directLaunchOfBatchShim(shimPath, {
      readFile: () => npmCmdShim(CMD_TARGET),
      fileExists: () => true,
    });
    expect(launch).toEqual({ program: siblingNode, script: target });
  });

  it('runs a binary target as it is', () => {
    const binaryTarget = 'node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe';
    const launch = directLaunchOfBatchShim(shimPath, {
      readFile: () => npmCmdShim(binaryTarget),
      fileExists: () => true,
    });
    expect(launch?.script).toBeNull();
    expect(launch?.program.endsWith('claude.exe')).toBe(true);
  });

  it('refuses a target that is gone, since starting it would fail with no error', () => {
    const dependencies = { readFile: () => npmCmdShim(CMD_TARGET), fileExists: () => false };
    expect(directLaunchOfBatchShim(shimPath, dependencies)).toBeNull();
    expect(batchShimGiveUpOf(shimPath, dependencies)).toBe('target_missing');
  });

  it('refuses a file that is no shim, and one it cannot read, and says which', () => {
    const notAShim = { readFile: () => '@echo hello', fileExists: () => true };
    expect(directLaunchOfBatchShim(shimPath, notAShim)).toBeNull();
    expect(batchShimGiveUpOf(shimPath, notAShim)).toBe('unparsed');
    const unreadable = { readFile: (): string => { throw new Error('EACCES'); }, fileExists: () => true };
    expect(directLaunchOfBatchShim(shimPath, unreadable)).toBeNull();
    expect(batchShimGiveUpOf(shimPath, unreadable)).toBe('unreadable');
  });

  // Sentry DESKTOP-3Y recurred on 0.63.0 as `unparsed`, which named no shape to
  // support next. The shape is read from the shim's text and is never the text.
  describe('names the shape of a shim it cannot parse', () => {
    /** A wrapper with a comment that passes `%*` too, so a comment line is never read as the program line. */
    function wrapper(programLine: string): string {
      return ['@echo off', 'rem forwards every argument: %*', programLine, ''].join('\r\n');
    }

    const shapeRows: Array<[string, string, string]> = [
      ['a quoted program path with a drive', '"C:\\tools\\claude\\claude.exe" %*', 'absolute_path'],
      ['a quoted program path on a share', '"\\\\server\\share\\claude.exe" %*', 'absolute_path'],
      ['a quoted script path with a drive behind a bare node', 'node "D:\\apps\\claude\\cli.js" %*', 'absolute_path'],
      ['a target under another folder variable', '"%LOCALAPPDATA%\\Programs\\claude\\claude.exe" %*', 'env_var_path'],
      ['the shim folder with no quotes', 'node %~dp0cli.js %*', 'unquoted_shim_folder'],
      ['a program line with no quotes', 'C:\\tools\\claude.exe %*', 'unquoted_program'],
      ['a call to another batch file', 'call "%APPDATA%\\npm\\claude.cmd" %*', 'calls_batch'],
      ['a batch file run with no call', '"C:\\tools\\claude.bat" %*', 'calls_batch'],
      ['a quoted relative path', '"..\\lib\\claude.exe" %*', 'other'],
      ['only node.exe beside the shim, which is not in the shim folder family', '"%dp0%\\node.exe" %*', 'other'],
      ['a call after an ampersand, where only the command after it is read', 'cd /d "C:\\work" & call "C:\\tools\\claude.cmd" %*', 'calls_batch'],
      ['the shim folder with no quotes after an ampersand', 'cd /d "C:\\work" & node %~dp0cli.js %*', 'unquoted_shim_folder'],
      ['a batch file behind an echo-off at sign', '@"C:\\tools\\claude.bat" %*', 'calls_batch'],
      ['a call behind an echo-off at sign', '@call "%APPDATA%\\npm\\claude.cmd" %*', 'calls_batch'],
      ['a call in upper case', 'CALL "C:\\tools\\claude.cmd" %*', 'calls_batch'],
      ['a batch file under a variable with no quotes', '%NPM%\\codex.cmd %*', 'calls_batch'],
      ['a batch file under a variable given a word before the arguments', '"%NPM%\\codex.cmd" exec %*', 'calls_batch'],
      ['the shim folder spelled %dp0% with no quotes', 'node %dp0%\\cli.js %*', 'unquoted_shim_folder'],
      ['two program lines, where the last one wins', '"C:\\a\\first.exe" %*\r\n"..\\b\\second.exe" %*', 'other'],
      ['an echo-off before an ampersand, where the program gets the arguments', '@echo off & "C:\\tools\\claude.exe" %*', 'absolute_path'],
      ['a path with spaces and parentheses behind an echo-off at sign', '@"C:\\Program Files (x86)\\claude\\claude.exe" %*', 'absolute_path'],
      ['a caret continuation that joins the arguments to the program', '"C:\\tools\\claude.exe" ^\r\n  %*', 'absolute_path'],
      ['arguments kept in a variable for a later line', 'set "CLAUDE_ARGS=%*"\r\n"C:\\tools\\claude.exe" %CLAUDE_ARGS%', 'other'],
    ];

    it.each(shapeRows)('%s', (_label, programLine, shape) => {
      expect(batchShimShapeOf(wrapper(programLine))).toBe(shape);
    });

    // An `absolute_path` wrapper is read further (`absolute_path wrappers` below), and so is a target
    // under a variable that has a value. None has one here.
    it.each(shapeRows.filter(([, , shape]) => shape !== 'absolute_path'))('gives up unparsed for %s', (_label, programLine, shape) => {
      const dependencies = { readFile: () => wrapper(programLine), fileExists: () => true, environment: {} };
      expect(batchShimGiveUpDetailOf(shimPath, dependencies)).toEqual({ gaveUp: 'unparsed', shape });
      expect(batchShimGiveUpOf(shimPath, dependencies)).toBe('unparsed');
    });

    it('says when no line passes the arguments on', () => {
      const content = '@echo off\r\nrem %*\r\n:: %*\r\necho %*\r\necho(%*\r\n@echo off & rem %*\r\n';
      const dependencies = { readFile: () => content, fileExists: () => true };
      expect(batchShimGiveUpDetailOf(shimPath, dependencies)).toEqual({
        gaveUp: 'unparsed',
        shape: 'no_program_line',
        launcherArguments: 'none',
        launcherStarts: 'none',
        launcherLines: '1-9',
      });
    });

    // Sentry DESKTOP-3Y recurred on 0.72.0 as a Codex launcher that never writes
    // `%*`. These say what it does instead, so the reader can be taught it.
    describe('and what a launcher that never passes %* on does instead', () => {
      function launcherDetail(...lines: string[]): { launcherArguments?: string; launcherStarts?: string; launcherLines?: string } {
        const dependencies = { readFile: () => lines.join('\r\n'), fileExists: () => true };
        const detail = batchShimGiveUpDetailOf(shimPath, dependencies);
        expect(detail).toMatchObject({ gaveUp: 'unparsed', shape: 'no_program_line' });
        return { launcherArguments: detail?.launcherArguments, launcherStarts: detail?.launcherStarts, launcherLines: detail?.launcherLines };
      }

      it.each([
        ['numbered', 'numbered arguments', ['@echo off', 'codex.exe %1 %2 %3']],
        ['numbered', 'numbered arguments with their quotes off', ['codex.exe "%~1" "%~2"']],
        ['numbered', 'numbered arguments kept in a variable', ['set "ARGUMENTS=%1 %2"', 'codex.exe %ARGUMENTS%']],
        ['shift_loop', 'a shift loop, which reads %1 too', [
          '@echo off', 'set ARGUMENTS=', ':next', 'if "%~1"=="" goto run', 'set ARGUMENTS=%ARGUMENTS% %1', 'shift', 'goto next', ':run', 'codex.exe %ARGUMENTS%',
        ]],
        ['shift_loop', 'a shift after an ampersand', [':next', 'set ARGUMENTS=%ARGUMENTS% %1& shift', 'codex.exe %ARGUMENTS%']],
        ['none', 'a variable reference that ends in a plain 1', ['codex.exe %VERSION%1']],
        ['numbered', 'a variable reference, then a numbered argument', ['codex.exe %VERSION% %1']],
        ['numbered', 'a numbered argument right after a variable reference', ['codex.exe %VERSION%%1']],
        ['none', 'only the shim\'s own folder', ['node %~dp0cli.js']],
        ['none', 'a numbered argument it only tests', ['if "%1"=="" echo no arguments', 'codex.exe']],
        ['none', 'a numbered argument in a comment', ['rem codex.exe %1 %2', ':: shift', 'codex.exe']],
      ])('arguments %s: %s', (expected, _label, lines) => {
        expect(launcherDetail(...lines).launcherArguments).toBe(expected);
      });

      it.each([
        ['powershell', 'Windows PowerShell with a script', ['powershell.exe -NoProfile -File %~dp0codex.ps1 %1 %2']],
        ['powershell', 'pwsh by its full path', ['"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command codex %1']],
        ['powershell', 'a .ps1 handed to the PowerShell a variable names', ['set "PS=pwsh"', '"%PS%" -File "C:\\tools\\codex.ps1" %1']],
        ['powershell', 'PowerShell ahead of the node it also names', ['node --version >nul 2>&1', 'powershell -File codex.ps1 %1']],
        ['node', 'node with a script', ['@node "C:\\tools\\cli.js" %1 %2']],
        ['node', 'node in the shim folder', ['%~dp0node.exe %~dp0cli.js %1']],
        ['node', 'a script handed to what a variable names', ['"%_prog%" "C:\\tools\\cli.mjs" %1']],
        ['node', 'node in a block, past a condition', ['if exist "C:\\tools\\codex.exe" (', '  set FOUND=1', ') else (', '  node cli.js %1', ')']],
        ['node', 'node through cmd /c', ['cmd /d /c node cli.js %1']],
        ['exe', 'a program by its path', ['"C:\\tools\\codex\\codex.exe" %1 %2']],
        ['exe', 'a program started with a title', ['start "" /b /wait codex.exe %1']],
        ['exe', 'a program after a one-line condition', ['if "%1"=="" codex.exe']],
        ['exe', 'a program after a condition with doubled quotes', ['if ""%1""=="""" codex.exe']],
        ['exe', 'a program after a start with a title and a switch', ['start /b "" codex.exe %1']],
        ['exe', 'a program by a relative path that begins with a command word', ['path\\to\\codex.exe %1']],
        ['exe', 'a program named like a command', ['copy.exe %1']],
        ['node', 'node behind repeated echo-off marks', ['@@node cli.js %1']],
        ['none', 'a cd with no space before its dots', ['cd..']],
        ['none', 'an exit with no space before its switch', ['exit/b 1']],
        ['none', 'a goto with a colon and no space', ['goto:eof']],
        ['none', 'where.exe looking a program up', ['where.exe codex']],
        ['none', 'doubled-quote conditions that only jump', ['if ""%1""=="""" goto doneStart', 'if ""%1""==""-flag"" goto next', 'shift', ':doneStart']],
        ['other', 'another batch file', ['call "%APPDATA%\\npm\\codex.cmd" %1 %2']],
        ['other', 'a bare name', ['codex %1 %2']],
        ['none', 'only cmd\'s own commands', ['@echo off', 'setlocal', 'cd /d "%~dp0"', 'set NODE_PATH=C:\\node\\node.exe', 'if exist "C:\\a\\codex.exe" goto done', 'call :done', ':done', 'exit /b 1']],
        ['none', 'an if and else that start nothing', ['if "%1"=="" (', '  set FOUND=1', ') else (', '  set FOUND=2', ')']],
        ['none', 'an echo that names a program, and a for that lists one', ['echo Install node.js (v18) first', 'for %%p in (node.exe pwsh.exe) do set FOUND=%%p']],
      ])('starts %s: %s', (expected, _label, lines) => {
        expect(launcherDetail(...lines).launcherStarts).toBe(expected);
      });

      // The shape of the argument loop Apache Ant's ant.bat publishes, in our own words.
      const antStyleLoop = [
        '@echo off',
        'set TOOL_ARGS=',
        ':collect',
        'if ""%1""=="""" goto collected',
        'if ""%1""==""-flag"" goto flagged',
        ':flagged',
        'set TOOL_ARGS=%TOOL_ARGS% %1',
        'shift',
        'goto collect',
        ':collected',
      ];

      it('reads an argument loop of doubled-quote conditions as starting nothing', () => {
        expect(launcherDetail(...antStyleLoop)).toEqual({ launcherArguments: 'shift_loop', launcherStarts: 'none', launcherLines: '10-49' });
      });

      it('reads the whole detail of that loop once it runs a program with its variable', () => {
        const detail = launcherDetail(...antStyleLoop, 'java.exe -jar tool.jar %TOOL_ARGS%');
        expect(detail).toEqual({ launcherArguments: 'shift_loop', launcherStarts: 'exe', launcherLines: '10-49' });
      });

      it.each([
        [0, '0'],
        [1, '1-9'],
        [9, '1-9'],
        [10, '10-49'],
        [49, '10-49'],
        [50, '50+'],
      ])('counts %i lines that are not blank as %s', (lineCount, bucket) => {
        const lines = Array.from({ length: lineCount }, () => 'rem a line');
        expect(launcherDetail(...lines, '', '  ').launcherLines).toBe(bucket);
      });
    });

    it('reads a shim with LF line endings and a shim folder in upper case', () => {
      const dependencies = { readFile: () => '@echo off\nnode %~DP0cli.js %*\n', fileExists: () => true };
      expect(batchShimGiveUpDetailOf(shimPath, dependencies)).toEqual({ gaveUp: 'unparsed', shape: 'unquoted_shim_folder' });
    });

    it('refuses scoop\'s shim for a PowerShell script as two starts, keeping its absolute shape', () => {
      const scoopShim = scoopPs1CmdShim('C:\\Users\\dev\\scoop\\apps\\scoop\\current\\bin\\scoop.ps1');
      const dependencies = { readFile: () => scoopShim, fileExists: () => true };
      expect(batchShimGiveUpDetailOf(shimPath, dependencies)).toEqual({
        gaveUp: 'target_ps1',
        ps1: 'two_starts',
        shape: 'absolute_path',
        target: 'present',
        targetKind: 'ps1',
      });
      expect(directLaunchOfBatchShim(shimPath, dependencies)).toBeNull();
    });

    it('gives no shape for an npm shim, which still parses, or a give-up that is not unparsed', () => {
      const parsed = { readFile: () => npmCmdShim(CMD_TARGET), fileExists: (candidate: string) => candidate === target };
      expect(directLaunchOfBatchShim(shimPath, parsed)).toEqual({ program: 'node', script: target });
      expect(batchShimGiveUpDetailOf(shimPath, parsed)).toBeNull();
      const gone = { readFile: () => npmCmdShim(CMD_TARGET), fileExists: () => false };
      expect(batchShimGiveUpDetailOf(shimPath, gone)).toEqual({ gaveUp: 'target_missing' });
    });
  });

  // Sentry DESKTOP-3Y recurred on 0.65.0 as a Claude wrapper that quotes its
  // target in full (`absolute_path`): every launch past cmd's typed budget was
  // refused. Such a wrapper starts its target directly when its line says
  // exactly what it starts, and otherwise names the target's presence and kind.
  describe('absolute_path wrappers', () => {
    const exeTarget = 'C:\\tools\\claude\\claude.exe';
    const scriptTarget = 'D:\\apps\\claude\\cli.js';
    const namedNode = 'C:\\node\\node.exe';

    function wrapperOf(...lines: string[]): string {
      return ['@echo off', ...lines, ''].join('\r\n');
    }

    describe('starts the target directly', () => {
      it.each([
        ['a program quoted in full', `"${exeTarget}" %*`, exeTarget],
        ['one behind an echo-off at sign, with spaces and parentheses', '@"C:\\Program Files (x86)\\claude\\claude.exe" %*', 'C:\\Program Files (x86)\\claude\\claude.exe'],
        ['one whose arguments a caret joins to it', `"${exeTarget}" ^\r\n  %*`, exeTarget],
        ['one after an echo-off and an ampersand', `@echo off & "${exeTarget}" %*`, exeTarget],
        ['one on a share', '"\\\\server\\share\\claude.exe" %*', '\\\\server\\share\\claude.exe'],
      ])('runs %s as it is', (_label, programLine, program) => {
        const disk = fakeDisk({ [shimPath]: wrapperOf(programLine) }, [program]);
        expect(directLaunchOfBatchShim(shimPath, disk)).toEqual({ program, script: null });
      });

      it('reads a wrapper whose rem line also names the target, and checks only the called one', () => {
        const checked: string[] = [];
        const dependencies = {
          readFile: () => `@rem ${exeTarget}\r\n@"${exeTarget}"  %*\r\n`,
          fileExists: (candidate: string): boolean => {
            checked.push(candidate);
            return true;
          },
        };
        expect(directLaunchOfBatchShim(shimPath, dependencies)).toEqual({ program: exeTarget, script: null });
        expect(checked).toEqual([exeTarget]);
      });

      it('runs a Node script with the node.exe the wrapper quotes in full', () => {
        const disk = fakeDisk({ [shimPath]: wrapperOf(`"${namedNode}" "${scriptTarget}" %*`) }, [namedNode, scriptTarget]);
        expect(directLaunchOfBatchShim(shimPath, disk)).toEqual({ program: namedNode, script: scriptTarget });
      });

      it.each([
        ['a bare node', `node "${scriptTarget}" %*`],
        ['a bare node.exe', `node.exe "${scriptTarget}" %*`],
      ])('runs a Node script behind %s with node', (_label, programLine) => {
        const disk = fakeDisk({ [shimPath]: wrapperOf(programLine) }, [scriptTarget]);
        expect(directLaunchOfBatchShim(shimPath, disk)).toEqual({ program: 'node', script: scriptTarget });
      });

      it('runs a Node script with the node.exe beside the shim when the wrapper names that one', () => {
        const disk = fakeDisk({ [shimPath]: wrapperOf(`"%~dp0node.exe" "${scriptTarget}" %*`) }, [siblingNode, scriptTarget]);
        expect(directLaunchOfBatchShim(shimPath, disk)).toEqual({ program: siblingNode, script: scriptTarget });
      });

      it.each([
        ['a bare node', 'node', 'node'],
        ['a node.exe quoted in full', `"${namedNode}"`, namedNode],
      ])('runs a script with no extension behind %s', (_label, nodeWord, program) => {
        const extensionlessTarget = 'C:\\tools\\kilo\\bin\\kilo';
        const disk = fakeDisk({ [shimPath]: wrapperOf(`${nodeWord} "${extensionlessTarget}" %*`) }, [namedNode, extensionlessTarget]);
        expect(directLaunchOfBatchShim(shimPath, disk)).toEqual({ program, script: extensionlessTarget });
      });

      it('starts a .ps1 through the PowerShell the wrapper hands it to, with its flags', () => {
        const ps1Target = 'C:\\tools\\claude\\claude.ps1';
        const disk = fakeDisk({ [shimPath]: wrapperOf(`powershell -NoProfile -File "${ps1Target}" %*`) }, [ps1Target]);
        expect(directLaunchOfBatchShim(shimPath, disk)).toEqual({
          program: 'powershell',
          programArguments: ['-NoProfile', '-File'],
          script: ps1Target,
        });
      });

      it('reads a wrapper reached as the inner shim of a chain', () => {
        const innerShim = path.join(directory, 'inner.cmd');
        const disk = fakeDisk({ [shimPath]: npmDirectCmdShim('inner.cmd'), [innerShim]: wrapperOf(`"${exeTarget}" %*`) }, [exeTarget]);
        expect(directLaunchOfBatchShim(shimPath, disk)).toEqual({ program: exeTarget, script: null });
      });
    });

    describe('gives up, keeping its shape and naming its target', () => {
      it('says a wrapper whose target is gone is missing, checking only that path', () => {
        const checked: string[] = [];
        const dependencies = {
          readFile: () => wrapperOf(`"${exeTarget}" %*`),
          fileExists: (candidate: string): boolean => {
            checked.push(candidate);
            return false;
          },
        };
        expect(batchShimGiveUpDetailOf(shimPath, dependencies)).toEqual({
          gaveUp: 'target_missing',
          shape: 'absolute_path',
          target: 'missing',
          targetKind: 'exe',
        });
        expect(checked).toEqual([exeTarget]);
      });

      it.each([
        ['a .cmd it hands to another program', '"C:\\Windows\\System32\\cmd.exe" /c "C:\\tools\\claude.cmd" %*', 'target_batch', 'batch'],
        ['a program behind a runner', `"C:\\tools\\runner.exe" "${exeTarget}" %*`, 'unparsed', 'exe'],
        ['a flag between the program and the arguments', `"${exeTarget}" --verbose %*`, 'unparsed', 'exe'],
        ['a second command after the arguments', `"${exeTarget}" %* & exit /b`, 'unparsed', 'exe'],
        ['two different starts', `"${exeTarget}" %*\r\n"C:\\other\\claude.exe" %*`, 'unparsed', 'exe'],
        ['a Node script behind a named node.exe that is gone', `"${namedNode}" "${scriptTarget}" %*`, 'unparsed', 'script_js'],
        ['a Node script behind another program', `"C:\\tools\\bun.exe" "${scriptTarget}" %*`, 'unparsed', 'script_js'],
        ['a folder change before the program', `cd /d "C:\\work"\r\n"${exeTarget}" %*`, 'own_setup', 'exe'],
        ['a Node script whose wrapper sets NODE_PATH', `set "NODE_PATH=C:\\lib"\r\nnode "${scriptTarget}" %*`, 'node_path', 'script_js'],
        ['a Python script', 'python "C:\\tools\\claude.py" %*', 'target_other', 'other'],
        ['a file with no extension', 'sh "C:\\tools\\claude" %*', 'target_extensionless', 'extensionless'],
        ['a file with no extension that is itself the program', '"C:\\tools\\node" %*', 'target_extensionless', 'extensionless'],
        // A wrapper's direct start carries no flags, so starting this one would drop the flag.
        ['a file with no extension behind a node given a flag', 'node --no-warnings "C:\\tools\\claude" %*', 'target_extensionless', 'extensionless'],
        ['a file with no extension behind a node whose wrapper sets NODE_PATH', 'set "NODE_PATH=C:\\lib"\r\nnode "C:\\tools\\claude" %*', 'node_path', 'extensionless'],
        ['a file with no extension behind a node, after a folder change', 'cd /d "C:\\work"\r\nnode "C:\\tools\\claude" %*', 'own_setup', 'extensionless'],
        ['a file with no extension behind sh, after a folder change', 'cd /d "C:\\work"\r\nsh "C:\\tools\\claude" %*', 'target_extensionless', 'extensionless'],
      ])('for %s', (_label, programLine, gaveUp, targetKind) => {
        const dependencies = { readFile: () => wrapperOf(programLine), fileExists: (candidate: string) => candidate !== namedNode };
        expect(batchShimGiveUpDetailOf(shimPath, dependencies)).toEqual({ gaveUp, shape: 'absolute_path', target: 'present', targetKind });
        expect(directLaunchOfBatchShim(shimPath, dependencies)).toBeNull();
      });

      it('reads no further a target with a %NAME% in it that has no value', () => {
        const dependencies = { readFile: () => wrapperOf('"C:\\%TOOLS%\\claude.exe" %*'), fileExists: () => true, environment: {} };
        expect(batchShimGiveUpDetailOf(shimPath, dependencies)).toEqual({ gaveUp: 'unparsed', shape: 'absolute_path' });
      });
    });

    // A direct start drops every other command of the wrapper, so a wrapper
    // that runs one beside its start is refused (`nothingElseRuns`).
    describe('reads what else the wrapper runs beside its start', () => {
      const ps1Target = 'C:\\tools\\claude\\claude.ps1';
      const ps1Line = `powershell -NoProfile -File "${ps1Target}" %*`;

      /** The wrapper on a fake disk holding its target, so only the wrapper's own lines decide the outcome. */
      function diskOf(content: string, target: string): ReturnType<typeof fakeDisk> {
        return fakeDisk({ [shimPath]: content }, [target]);
      }

      it.each([
        ['a call on a line before', [ 'call "C:\\tools\\env.cmd"', `"${exeTarget}" %*`]],
        ['a guarded folder change on a line before', ['if exist "C:\\work" cd /d "C:\\work"', `"${exeTarget}" %*`]],
        ['a pushd on a line before', ['pushd "C:\\work"', `"${exeTarget}" %*`]],
        ['a chdir on a line before', ['chdir C:\\work', `"${exeTarget}" %*`]],
        ['a folder change behind an echo-off at sign on a line before', ['@cd /d C:\\work', `"${exeTarget}" %*`]],
        ['a folder change before the program on its own line', [`cd /d "C:\\work" & "${exeTarget}" %*`]],
        ['a setlocal with delayed expansion on a line before', ['setlocal EnableDelayedExpansion', `"${exeTarget}" %*`]],
        ['another program on a line before, which passes no arguments on', ['"C:\\tools\\prepare.exe"', `"${exeTarget}" %*`]],
        ['an if on a line after the start', [`"${exeTarget}" %*`, 'if errorlevel 1 pause']],
        // A line is as inert as every command on it: an inert first command does not hide the rest.
        ['a folder change behind an echo-off and an ampersand on a line before', ['@echo off & cd /d "C:\\work"', `"${exeTarget}" %*`]],
        ['a call behind a title and an ampersand on a line before', ['title Claude & call "C:\\tools\\env.cmd"', `"${exeTarget}" %*`]],
        ['a folder change behind a dp0 set and an ampersand on a line before', ['set "dp0=%~dp0" & cd /d C:\\work', `"${exeTarget}" %*`]],
        ['a call behind an echo and an ampersand on a line after the start', [`"${exeTarget}" %*`, 'echo done & call "C:\\tools\\cleanup.cmd"']],
        // A piped program reads what the wrapper hands it; a direct start would read the console.
        ['a program fed by a pipe', [`echo y | "${exeTarget}" %*`]],
        ['a program run only when the command before it fails', [`echo off || "${exeTarget}" %*`]],
      ])('gives up own_setup for %s', (_label, lines) => {
        const dependencies = diskOf(wrapperOf(...lines), exeTarget);
        expect(batchShimGiveUpDetailOf(shimPath, dependencies)).toEqual({
          gaveUp: 'own_setup',
          shape: 'absolute_path',
          target: 'present',
          targetKind: 'exe',
        });
        expect(directLaunchOfBatchShim(shimPath, dependencies)).toBeNull();
      });

      it.each([
        ['a setlocal before and an exit after', ['setlocal', `"${exeTarget}" %*`, 'exit /b %ERRORLEVEL%'], exeTarget],
        ['a title and a comment before and an endlocal after', ['title Claude', ':: a comment', `"${exeTarget}" %*`, 'endlocal'], exeTarget],
        ['a target whose path starts with cd, which is the program and not a folder change', ['"C:\\cdtools\\claude.exe" %*'], 'C:\\cdtools\\claude.exe'],
        ['a dp0 variable set before it, which is the wrapper\'s own folder', ['set "dp0=%~dp0"', `"${exeTarget}" %*`], exeTarget],
        ['a setlocal that turns delayed expansion off before it', ['setlocal EnableExtensions DisableDelayedExpansion', `"${exeTarget}" %*`], exeTarget],
        ['a comment line whose text holds an ampersand, which cmd reads no further', ['rem setup & cd /d C:\\work', `"${exeTarget}" %*`], exeTarget],
      ])('still starts the program directly with %s', (_label, lines, program) => {
        const dependencies = diskOf(wrapperOf(...lines), program);
        expect(directLaunchOfBatchShim(shimPath, dependencies)).toEqual({ program, script: null });
        expect(batchShimGiveUpDetailOf(shimPath, dependencies)).toBeNull();
      });

      it.each([
        ['an endpoint', 'set "ANTHROPIC_BASE_URL=http://localhost:8080"', { ANTHROPIC_BASE_URL: 'http://localhost:8080' }],
        // A hand-written wrapper's PATHEXT or _prog is meant for what it starts, unlike npm's.
        ['its own PATHEXT', 'set "PATHEXT=.EXE"', { PATHEXT: '.EXE' }],
        ['its own _prog', 'set "_prog=x"', { _prog: 'x' }],
      ])('carries %s the wrapper sets into the start', (_label, setLine, environment) => {
        const dependencies = { ...diskOf(wrapperOf(setLine, `"${exeTarget}" %*`), exeTarget), environment: {} };
        expect(directLaunchOfBatchShim(shimPath, dependencies)).toEqual({ program: exeTarget, script: null, environment });
        expect(batchShimGiveUpDetailOf(shimPath, dependencies)).toBeNull();
      });

      it('carries a variable into a Node script\'s start', () => {
        const dependencies = diskOf(wrapperOf('set "FOO=1"', `node "${scriptTarget}" %*`), scriptTarget);
        expect(directLaunchOfBatchShim(shimPath, dependencies)).toEqual({ program: 'node', script: scriptTarget, environment: { FOO: '1' } });
      });

      // A wrapper clears a variable so what it starts does not inherit it, so a direct start must not either.
      it('carries a variable the wrapper unsets into the start', () => {
        const dependencies = { ...diskOf(wrapperOf('set ANTHROPIC_API_KEY=', `"${exeTarget}" %*`), exeTarget), environment: {} };
        expect(directLaunchOfBatchShim(shimPath, dependencies)).toEqual({ program: exeTarget, script: null, unset: ['ANTHROPIC_API_KEY'] });
        expect(batchShimGiveUpDetailOf(shimPath, dependencies)).toBeNull();
      });

      it('gives up own_setup, naming the shape, for a variable it cannot carry', () => {
        const dependencies = diskOf(wrapperOf('set /a COUNT=1', `"${exeTarget}" %*`), exeTarget);
        expect(batchShimGiveUpDetailOf(shimPath, dependencies)).toEqual({
          gaveUp: 'own_setup',
          shape: 'absolute_path',
          target: 'present',
          targetKind: 'exe',
          variable: 'switch',
          variableName: 'other',
        });
        expect(directLaunchOfBatchShim(shimPath, dependencies)).toBeNull();
      });

      it('gives up unparsed, never falling back to a bare node, when the node.exe beside the shim is not on disk', () => {
        const dependencies = diskOf(wrapperOf(`"%~dp0node.exe" "${scriptTarget}" %*`), scriptTarget);
        expect(batchShimGiveUpDetailOf(shimPath, dependencies)).toEqual({
          gaveUp: 'unparsed',
          shape: 'absolute_path',
          target: 'present',
          targetKind: 'script_js',
        });
        expect(directLaunchOfBatchShim(shimPath, dependencies)).toBeNull();
      });

      it('reads a script extension and a batch extension without regard to case', () => {
        const mjsTarget = 'D:\\apps\\claude\\cli.MJS';
        const mjsDependencies = diskOf(wrapperOf(`node "${mjsTarget}" %*`), mjsTarget);
        expect(directLaunchOfBatchShim(shimPath, mjsDependencies)).toEqual({ program: 'node', script: mjsTarget });

        const batTarget = 'C:\\tools\\claude.BAT';
        const batDependencies = diskOf(wrapperOf(`"C:\\Windows\\System32\\cmd.exe" /c "${batTarget}" %*`), batTarget);
        expect(batchShimGiveUpDetailOf(shimPath, batDependencies)).toEqual({
          gaveUp: 'target_batch',
          shape: 'absolute_path',
          target: 'present',
          targetKind: 'batch',
        });
        expect(directLaunchOfBatchShim(shimPath, batDependencies)).toBeNull();
      });

      describe('for a .ps1 target', () => {
        const ps1Detail = { shape: 'absolute_path', target: 'present', targetKind: 'ps1' } as const;

        it('carries a variable the wrapper sets into the PowerShell start', () => {
          const dependencies = diskOf(wrapperOf('set "X=1"', ps1Line), ps1Target);
          expect(directLaunchOfBatchShim(shimPath, dependencies)).toEqual({
            program: 'powershell',
            programArguments: ['-NoProfile', '-File'],
            script: ps1Target,
            environment: { X: '1' },
          });
        });

        it('gives up target_ps1 as own_variable, naming the shape, for a variable it cannot carry', () => {
          const dependencies = diskOf(wrapperOf('set "PATH=!PATH!;C:\\tools"', ps1Line), ps1Target);
          expect(batchShimGiveUpDetailOf(shimPath, dependencies)).toEqual({
            gaveUp: 'target_ps1',
            ps1: 'own_variable',
            ...ps1Detail,
            variable: 'delayed_expansion',
            variableName: 'path',
          });
          expect(directLaunchOfBatchShim(shimPath, dependencies)).toBeNull();
        });

        it('gives up node_path when the wrapper sets NODE_PATH, which the script may read', () => {
          const dependencies = diskOf(wrapperOf('set "NODE_PATH=C:\\lib"', ps1Line), ps1Target);
          expect(batchShimGiveUpDetailOf(shimPath, dependencies)).toEqual({ gaveUp: 'node_path', ...ps1Detail });
          expect(directLaunchOfBatchShim(shimPath, dependencies)).toBeNull();
        });

        it('gives up own_setup when the wrapper runs a call before the start', () => {
          const dependencies = diskOf(wrapperOf('call "C:\\tools\\env.cmd"', ps1Line), ps1Target);
          expect(batchShimGiveUpDetailOf(shimPath, dependencies)).toEqual({ gaveUp: 'own_setup', ...ps1Detail });
          expect(directLaunchOfBatchShim(shimPath, dependencies)).toBeNull();
        });

        it('starts a script under a path with spaces and parentheses, which the line is matched against literally', () => {
          const spacedTarget = 'C:\\Program Files (x86)\\claude\\claude.ps1';
          const dependencies = diskOf(wrapperOf(`powershell -NoProfile -File "${spacedTarget}" %*`), spacedTarget);
          expect(directLaunchOfBatchShim(shimPath, dependencies)).toEqual({
            program: 'powershell',
            programArguments: ['-NoProfile', '-File'],
            script: spacedTarget,
          });
        });
      });
    });
  });

  // Sentry DESKTOP-3Y on 0.77.0: a Codex launcher whose program sits under a %NAME% was refused
  // for a prompt holding a cmd operator. The name is read as cmd reads it, or the start is refused.
  describe('wrappers that name their program through a variable', () => {
    const LOCALAPPDATA = 'C:\\Users\\dev\\AppData\\Local';
    const exeTarget = `${LOCALAPPDATA}\\Programs\\codex\\codex.exe`;
    const exeLine = '"%LOCALAPPDATA%\\Programs\\codex\\codex.exe" %*';

    /** The wrapper on a fake disk, read against only the variables named. */
    function dependenciesOf(lines: string[], environment: Record<string, string>, onDisk: string[]) {
      return { ...fakeDisk({ [shimPath]: ['@echo off', ...lines, ''].join('\r\n') }, onDisk), environment };
    }

    const startRows: Array<[string, string, Record<string, string>, string]> = [
      ['the variable the spawn sets', exeLine, { LOCALAPPDATA }, exeTarget],
      ['a name the shim spells in another case', exeLine.replace('LOCALAPPDATA', 'LocalAppData'), { LOCALAPPDATA }, exeTarget],
      ['a variable that holds the whole path', '"%CODEX_BIN%" %*', { CODEX_BIN: exeTarget }, exeTarget],
      ['a variable in the middle of the path', '"C:\\Users\\%USERNAME%\\codex.exe" %*', { USERNAME: 'dev' }, 'C:\\Users\\dev\\codex.exe'],
      ['two variables', '"%ROOT%\\%EDITION%\\codex.exe" %*', { ROOT: 'D:\\tools', EDITION: 'stable' }, 'D:\\tools\\stable\\codex.exe'],
      [
        'a name with parentheses, and a path with spaces',
        '"%ProgramFiles(x86)%\\Open AI\\codex.exe" %*',
        { 'ProgramFiles(x86)': 'C:\\Program Files (x86)' },
        'C:\\Program Files (x86)\\Open AI\\codex.exe',
      ],
      ['a folder on a share', '@"%TOOLS%\\codex.exe" %*', { TOOLS: '\\\\server\\share' }, '\\\\server\\share\\codex.exe'],
    ];

    it.each(startRows)('starts the program under %s', (_label, line, environment, program) => {
      const dependencies = dependenciesOf([line], environment, [program]);
      expect(directLaunchOfBatchShim(shimPath, dependencies)).toEqual({ program, script: null });
      expect(batchShimGiveUpDetailOf(shimPath, dependencies)).toBeNull();
    });

    it('reads a variable the shim sets itself over the inherited one, and carries it', () => {
      const lines = ['setlocal', 'set "ROOT=D:\\shim"', '"%root%\\codex.exe" %*', 'exit /b %ERRORLEVEL%'];
      const dependencies = dependenciesOf(lines, { Root: 'C:\\inherited' }, ['D:\\shim\\codex.exe', 'C:\\inherited\\codex.exe']);
      expect(directLaunchOfBatchShim(shimPath, dependencies)).toEqual({
        program: 'D:\\shim\\codex.exe',
        script: null,
        environment: { Root: 'D:\\shim' },
      });
    });

    // cmd expands a whole line before it runs any of it.
    it('reads a variable set on the start line itself as it stood before the line', () => {
      const line = 'set "ROOT=D:\\new" & "%ROOT%\\codex.exe" %*';
      const onDisk = ['C:\\old\\codex.exe', 'D:\\new\\codex.exe'];
      expect(directLaunchOfBatchShim(shimPath, dependenciesOf([line], { ROOT: 'C:\\old' }, onDisk)))
        .toEqual({ program: 'C:\\old\\codex.exe', script: null, environment: { ROOT: 'D:\\new' } });
      expect(batchShimGiveUpDetailOf(shimPath, dependenciesOf([line], {}, onDisk))).toEqual({ gaveUp: 'unparsed', shape: 'env_var_path' });
    });

    const refusedRows: Array<[string, string[], Record<string, string>, string]> = [
      ['a variable with no value', [exeLine], {}, 'env_var_path'],
      ['a variable set to nothing', ['"C:\\%EMPTY%\\codex.exe" %*'], { EMPTY: '' }, 'absolute_path'],
      ['a variable the shim unset, though it is inherited', ['set LOCALAPPDATA=', exeLine], { LOCALAPPDATA }, 'env_var_path'],
      ['a substring', ['"%ROOT:~0,3%codex.exe" %*'], { ROOT: 'C:\\tools' }, 'env_var_path'],
      ['a substitution', ['"%ROOT:a=b%\\codex.exe" %*'], { ROOT: 'C:\\tools' }, 'env_var_path'],
      ['delayed expansion', ['"!ROOT!\\codex.exe" %*'], { ROOT: 'C:\\tools' }, 'other'],
      ['delayed expansion behind a variable', ['"%ROOT%\\!EDITION!\\codex.exe" %*'], { ROOT: 'C:\\tools', EDITION: 'stable' }, 'env_var_path'],
      // cmd does not expand a value twice, so the path it starts holds the reference as text.
      ['a value that begins with another reference', ['"%ROOT%\\codex.exe" %*'], { ROOT: '%DRIVE%\\tools', DRIVE: 'C:' }, 'env_var_path'],
      ['a value that holds another reference', ['"%ROOT%\\codex.exe" %*'], { ROOT: 'C:\\%NAME%', NAME: 'tools' }, 'env_var_path'],
      ['a value that holds a quote', ['"C:\\%ROOT%\\codex.exe" %*'], { ROOT: 'to"ols' }, 'absolute_path'],
      ['a value that names no drive', ['"%ROOT%\\codex.exe" %*'], { ROOT: '\\tools' }, 'env_var_path'],
      ['a relative value', ['"%ROOT%\\codex.exe" %*'], { ROOT: '..\\tools' }, 'env_var_path'],
      ['a variable a generator sets for itself', ['"%NODE_PATH%\\codex.exe" %*'], { NODE_PATH: 'C:\\tools' }, 'env_var_path'],
    ];

    it.each(refusedRows)('refuses %s, naming the shape alone', (_label, lines, environment, shape) => {
      const dependencies = { ...dependenciesOf(lines, environment, []), fileExists: () => true };
      expect(directLaunchOfBatchShim(shimPath, dependencies)).toBeNull();
      expect(batchShimGiveUpDetailOf(shimPath, dependencies)).toEqual({ gaveUp: 'unparsed', shape });
    });

    it('refuses a variable the shim may or may not set, naming why, and no target', () => {
      const lines = ['if not defined ROOT set "ROOT=C:\\tools"', '"%ROOT%\\codex.exe" %*'];
      const dependencies = dependenciesOf(lines, { ROOT: 'D:\\mine' }, ['D:\\mine\\codex.exe']);
      expect(directLaunchOfBatchShim(shimPath, dependencies)).toBeNull();
      expect(batchShimGiveUpDetailOf(shimPath, dependencies)).toEqual({
        gaveUp: 'own_setup',
        shape: 'env_var_path',
        variable: 'conditional',
        variableName: 'other',
      });
    });

    it.each([
      ['a program that is gone', [exeLine], [], { gaveUp: 'target_missing', target: 'missing', targetKind: 'exe' }],
      ['a folder change beside the start', ['cd /d C:\\work', exeLine], [exeTarget], { gaveUp: 'own_setup', target: 'present', targetKind: 'exe' }],
      ['a flag before the arguments', [exeLine.replace('%*', 'exec %*')], [exeTarget], { gaveUp: 'unparsed', target: 'present', targetKind: 'exe' }],
    ])('puts the expanded path through an absolute wrapper\'s checks, and refuses %s', (_label, lines, onDisk, expected) => {
      expect(batchShimGiveUpDetailOf(shimPath, dependenciesOf(lines, { LOCALAPPDATA }, onDisk))).toEqual({ shape: 'env_var_path', ...expected });
    });

    describe('behind another program', () => {
      const APPDATA = 'C:\\Users\\dev\\AppData\\Roaming';
      const script = `${APPDATA}\\npm\\node_modules\\@openai\\codex\\bin\\codex.js`;
      const scriptWord = '"%APPDATA%\\npm\\node_modules\\@openai\\codex\\bin\\codex.js"';
      const node = 'C:\\Program Files\\nodejs\\node.exe';

      it.each([
        ['a bare node', 'node', 'node'],
        ['a node.exe under a variable of its own', '"%ProgramFiles%\\nodejs\\node.exe"', node],
        ['a variable that holds the path of node.exe', '"%NODE_EXE%"', node],
      ])('starts a script with %s', (_label, nodeWord, program) => {
        const environment = { APPDATA, ProgramFiles: 'C:\\Program Files', NODE_EXE: node };
        const dependencies = dependenciesOf([`${nodeWord} ${scriptWord} %*`], environment, [script, node]);
        expect(directLaunchOfBatchShim(shimPath, dependencies)).toEqual({ program, script });
      });

      it.each<[string, string, Record<string, string>]>([
        ['sits under a variable with no value', '"%NODE_HOME%\\node.exe"', {}],
        // With no quotes around it, cmd would split the value at its space.
        ['is a variable with no quotes around it', '%NODE_EXE%', { NODE_EXE: node }],
      ])('refuses a script whose node %s', (_label, nodeWord, environment) => {
        const dependencies = dependenciesOf([`${nodeWord} ${scriptWord} %*`], { APPDATA, ...environment }, [script, node]);
        expect(batchShimGiveUpDetailOf(shimPath, dependencies)).toEqual({
          gaveUp: 'unparsed',
          shape: 'env_var_path',
          target: 'present',
          targetKind: 'script_js',
        });
      });

      it('starts a .ps1 through its PowerShell, both read with the shim\'s own variable over the inherited one', () => {
        const lines = ['set "ROOT=D:\\shim"', '"%ROOT%\\pwsh.exe" -NoProfile -File "%ROOT%\\codex.ps1" %*'];
        const onDisk = ['D:\\shim\\pwsh.exe', 'D:\\shim\\codex.ps1', 'C:\\inherited\\pwsh.exe'];
        expect(directLaunchOfBatchShim(shimPath, dependenciesOf(lines, { ROOT: 'C:\\inherited' }, onDisk))).toEqual({
          program: 'D:\\shim\\pwsh.exe',
          programArguments: ['-NoProfile', '-File'],
          script: 'D:\\shim\\codex.ps1',
          environment: { ROOT: 'D:\\shim' },
        });
      });

      // The program itself sits in a variable, so what cmd starts is the value that variable holds.
      describe('a PowerShell held in a variable', () => {
        const ps1Script = 'C:\\tools\\codex.ps1';
        const siblingPwsh = path.join(directory, 'pwsh.exe');

        function powerShellOf(lines: string[], environment: Record<string, string>, word: string) {
          const onDisk = [ps1Script, 'C:\\old\\pwsh.exe', 'D:\\new\\pwsh.exe', 'C:\\Power Shell\\pwsh.exe', siblingPwsh];
          const dependencies = dependenciesOf([...lines, `${word} -File "${ps1Script}" %*`], environment, onDisk);
          return directLaunchOfBatchShim(shimPath, dependencies)?.program ?? batchShimGiveUpDetailOf(shimPath, dependencies)?.ps1;
        }

        it.each([
          ['read as its SET left it, though a name in it changed later', ['set "PS=%ROOT%\\pwsh.exe"', 'set "ROOT=D:\\new"'], { ROOT: 'C:\\old' }, 'C:\\old\\pwsh.exe'],
          ['expanded once when it is set from itself', ['set "PS=%PS%\\pwsh.exe"'], { PS: 'C:\\old' }, 'C:\\old\\pwsh.exe'],
          ['of the shim\'s own over the inherited one', ['set "PS=D:\\new\\pwsh.exe"'], { PS: 'C:\\old\\pwsh.exe' }, 'D:\\new\\pwsh.exe'],
          ['it inherits', [], { PS: 'C:\\Power Shell\\pwsh.exe' }, 'C:\\Power Shell\\pwsh.exe'],
          ['that is a bare name', ['set "PS=pwsh"'], {}, 'pwsh'],
          ['in a wrapper\'s own _prog, as its SET left it', ['set "_prog=%ROOT%\\pwsh.exe"', 'set "ROOT=D:\\new"'], { ROOT: 'C:\\old' }, 'C:\\old\\pwsh.exe', '"%_prog%"'],
          ['beside the shim', ['set "PS=%~dp0pwsh.exe"'], {}, siblingPwsh],
        ])('starts one %s', (_label, lines, environment, program, word = '"%PS%"') => {
          expect(powerShellOf(lines, environment, word)).toBe(program);
        });

        it.each([
          ['set on the start line itself, which cmd expands before it sets it', [], {}, 'set "PS=pwsh" & "%PS%"', 'unset_variable'],
          ['whose value holds another reference, which cmd does not expand', [], { PS: '%ROOT%\\pwsh.exe', ROOT: 'C:\\old' }, '"%PS%"', 'program_not_full_path'],
          ['with a space in it and no quotes around it', [], { PS: 'C:\\Power Shell\\pwsh.exe' }, '%PS%', 'program_not_full_path'],
          ['the shim unset', ['set PS='], { PS: 'C:\\old\\pwsh.exe' }, '"%PS%"', 'unset_variable'],
        ])('answers one %s', (_label, lines, environment, word, expected) => {
          expect(powerShellOf(lines, environment, word)).toBe(expected);
        });
      });
    });

    describe('whose target is another shim', () => {
      const innerShimPath = 'C:\\npm\\codex.cmd';
      const program = 'C:\\codex\\codex.exe';
      const innerShim = `@echo off\r\n"${program}" %*\r\n`;

      function chainOf(lines: string[], inner = innerShim, onDisk = [program]) {
        return {
          ...fakeDisk({ [shimPath]: ['@echo off', ...lines, ''].join('\r\n'), [innerShimPath]: inner }, onDisk),
          environment: { NPM: 'C:\\npm', CODEX_BIN: innerShimPath },
        };
      }

      it.each([
        ['a path under a variable', '"%NPM%\\codex.cmd" %*'],
        ['a variable that holds the whole path', '"%CODEX_BIN%" %*'],
      ])('starts what the inner shim starts, for %s, with the outer shim\'s variable', (_label, line) => {
        expect(directLaunchOfBatchShim(shimPath, chainOf(['set "FOO=1"', line]))).toEqual({ program, script: null, environment: { FOO: '1' } });
      });

      it('gives up on one that is gone, one behind another program, and one that names itself', () => {
        const detail = { shape: 'env_var_path', targetKind: 'batch' };
        expect(batchShimGiveUpDetailOf(shimPath, chainOf(['"%NPM%\\gone.cmd" %*']))).toEqual({ ...detail, gaveUp: 'target_missing', target: 'missing' });
        expect(batchShimGiveUpDetailOf(shimPath, chainOf(['cmd /c "%NPM%\\codex.cmd" %*']))).toEqual({ ...detail, gaveUp: 'target_batch', target: 'present' });
        const loop = chainOf(['"%NPM%\\codex.cmd" %*'], '"%NPM%\\codex.cmd" %*\r\n');
        expect(batchShimGiveUpDetailOf(shimPath, loop)).toEqual({ ...detail, gaveUp: 'target_batch', target: 'present' });
      });

      it('refuses one whose outer shim runs something else beside it', () => {
        expect(batchShimGiveUpOf(shimPath, chainOf(['cd /d C:\\work', '"%NPM%\\codex.cmd" %*']))).toBe('own_setup');
      });

      // The outer shim's own line is judged before the inner shim is read, which would drop what it adds.
      it.each([
        ['passes a flag after the arguments', ['"%NPM%\\codex.cmd" %* --full-auto']],
        ['has two different starts', ['"C:\\other\\codex.exe" %*', '"%NPM%\\codex.cmd" %*']],
      ])('refuses one whose outer shim %s', (_label, lines) => {
        const dependencies = chainOf(lines);
        expect(batchShimGiveUpDetailOf(shimPath, dependencies)).toEqual({
          gaveUp: 'unparsed',
          shape: 'env_var_path',
          target: 'present',
          targetKind: 'batch',
        });
        expect(directLaunchOfBatchShim(shimPath, dependencies)).toBeNull();
      });

      it('refuses a Node script behind it when the outer shim sets NODE_PATH, which the script may read', () => {
        const script = 'C:\\codex\\cli.js';
        const lines = ['set "NODE_PATH=C:\\lib"', '"%NPM%\\codex.cmd" %*'];
        const dependencies = chainOf(lines, `@echo off\r\nnode "${script}" %*\r\n`, [script]);
        expect(batchShimGiveUpDetailOf(shimPath, dependencies)).toEqual({
          gaveUp: 'node_path',
          shape: 'absolute_path',
          target: 'present',
          targetKind: 'script_js',
        });
        expect(directLaunchOfBatchShim(shimPath, dependencies)).toBeNull();
      });

      describe('and the inner one is rooted at its own folder', () => {
        /** The outer shim sets `setLine` and runs the inner one, with both old and new programs on disk. */
        function startOf(setLine: string, inner: string, file: string, environment: Record<string, string>) {
          const script = path.join(path.dirname(innerShimPath), file);
          const outer = ['@echo off', setLine, '"%NPM%\\codex.cmd" %*', ''].join('\r\n');
          const programs = ['C:\\old\\pwsh.exe', 'D:\\new\\pwsh.exe', 'C:\\old\\node.exe', 'D:\\new\\node.exe'];
          const disk = fakeDisk({ [shimPath]: outer, [innerShimPath]: inner }, [script, ...programs]);
          return { script, launch: directLaunchOfBatchShim(shimPath, { ...disk, environment: { NPM: 'C:\\npm', ...environment } }) };
        }

        it.each([
          ['a .ps1', 'codex.ps1', 'pwsh.exe'],
          ['a script with no extension', 'codex', 'node.exe'],
        ])('reads the program it hands %s to with the outer shim\'s variable over the inherited one', (_label, file, program) => {
          const inner = `"%PROGRAMS%\\${program}" "%~dp0${file}" %*\r\n`;
          const { script, launch } = startOf('set "PROGRAMS=D:\\new"', inner, file, { PROGRAMS: 'C:\\old' });
          expect(launch).toEqual({ program: `D:\\new\\${program}`, script, environment: { PROGRAMS: 'D:\\new' } });
        });

        it.each([
          ['inherited', 'rem', {}],
          ['the outer shim set', 'set "_prog=D:\\new\\pwsh.exe"', { environment: { _prog: 'D:\\new\\pwsh.exe' } }],
        ])('reads npm\'s own _prog from the inner shim, never one %s', (_label, setLine, carried) => {
          const inner = npmCmdShim('codex.ps1', { program: 'pwsh' });
          const { script, launch } = startOf(setLine, inner, 'codex.ps1', { _prog: 'C:\\old\\pwsh.exe' });
          expect(launch).toEqual({ program: 'pwsh', script, ...carried });
        });

        // A `SET` after a jump may never run, so no value of the chain's is known.
        it('reads the inherited environment for a script with no extension when a SET could not be carried', () => {
          const inner = `goto start\r\n:start\r\nset "FOO=1"\r\n"%PROGRAMS%\\node.exe" "%~dp0codex" %*\r\n`;
          const { script, launch } = startOf('rem', inner, 'codex', { PROGRAMS: 'C:\\old' });
          expect(launch).toEqual({ program: 'C:\\old\\node.exe', script });
        });
      });
    });
  });

  // Sentry DESKTOP-3Y gave up with one word for every such target, so the
  // report could not say which layout its user had. Each shape has its own.
  it.each([
    ['a PowerShell script the shim hands to node', npmCmdShim('bin\\tool.ps1'), { gaveUp: 'target_ps1', ps1: 'other_program' }],
    ['the extensionless sh script cmd-shim hands to /bin/sh', npmCmdShim('node_modules\\.bin\\claude', { program: '/bin/sh' }), { gaveUp: 'target_extensionless' }],
    ['an extensionless script handed to a bare sh', npmCmdShim('bin\\tool', { program: 'sh' }), { gaveUp: 'target_extensionless' }],
    ['an extensionless script handed to bun', npmCmdShim('bin\\tool', { program: 'bun' }), { gaveUp: 'target_extensionless' }],
    ['an extensionless file called with no program', npmDirectCmdShim('bin\\tool'), { gaveUp: 'target_extensionless' }],
    ['an extensionless file called with no program by a shim that sets NODE_PATH', pnpmCmdShim('bin\\tool', { nodeScript: false, nodePath: 'C:\\lib' }), { gaveUp: 'target_extensionless' }],
    ['a shell script', npmCmdShim('bin\\tool.sh'), { gaveUp: 'target_other' }],
    ['a Python script', npmCmdShim('bin\\tool.py'), { gaveUp: 'target_other' }],
  ])('refuses %s and names its shape', (_label, shim, expected) => {
    const dependencies = { readFile: () => shim, fileExists: () => true };
    expect(directLaunchOfBatchShim(shimPath, dependencies)).toBeNull();
    expect(batchShimGiveUpOf(shimPath, dependencies)).toBe(expected.gaveUp);
    expect(batchShimGiveUpDetailOf(shimPath, dependencies)).toEqual(expected);
  });

  // Sentry DESKTOP-3Y on 0.75.0: Kilo's npm bin is `bin/kilo`, a node script with no
  // extension, and it was refused though every generator's shim hands it to node.
  describe('a shim that hands an extensionless script to node', () => {
    const extensionlessTarget = 'node_modules\\@kilocode\\cli\\bin\\kilo';
    const scriptPath = path.join(directory, 'node_modules', '@kilocode', 'cli', 'bin', 'kilo');
    const NODE_PATH = 'C:\\Users\\dev\\AppData\\Local\\pnpm\\global\\5\\node_modules\\.pnpm\\node_modules';

    it.each([
      ['npm (cmd-shim 8.0.0)', npmCmdShim(extensionlessTarget)],
      ['npm (cmd-shim 9.0.2)', npmCmdShim(extensionlessTarget, { cmdShimVersion: '9.0.2' })],
      ['pnpm and Yarn Berry', pnpmCmdShim(extensionlessTarget, { nodeScript: true })],
      ['Yarn classic', legacyNpmCmdShim(extensionlessTarget)],
    ])('starts node with the script under %s, with the node.exe beside the shim when it is there', (_generator, shim) => {
      const noSibling = fakeDisk({ [shimPath]: shim }, [scriptPath]);
      expect(directLaunchOfBatchShim(shimPath, noSibling)).toEqual({ program: 'node', script: scriptPath });
      expect(batchShimGiveUpDetailOf(shimPath, noSibling)).toBeNull();

      const withSibling = fakeDisk({ [shimPath]: shim }, [scriptPath, siblingNode]);
      expect(directLaunchOfBatchShim(shimPath, withSibling)).toEqual({ program: siblingNode, script: scriptPath });
    });

    it('carries a flag the script\'s first line gives node', () => {
      const disk = fakeDisk({ [shimPath]: npmCmdShim(extensionlessTarget, { programArguments: '--no-warnings' }) }, [scriptPath]);
      expect(directLaunchOfBatchShim(shimPath, disk)).toEqual({ program: 'node', programArguments: ['--no-warnings'], script: scriptPath });
    });

    it('carries a variable the shim sets', () => {
      const shim = `@echo off\r\nset "FOO=1"\r\nnode "%~dp0${extensionlessTarget}" %*\r\n`;
      const disk = { ...fakeDisk({ [shimPath]: shim }, [scriptPath]), environment: {} };
      expect(directLaunchOfBatchShim(shimPath, disk)).toEqual({ program: 'node', script: scriptPath, environment: { FOO: '1' } });
    });

    it('starts node without a variable it cannot carry, and refuses nothing', () => {
      const shim = `@echo off\r\nset /a FOO=1\r\nnode "%~dp0${extensionlessTarget}" %*\r\n`;
      const disk = { ...fakeDisk({ [shimPath]: shim }, [scriptPath]), environment: {} };
      const launch = directLaunchOfBatchShim(shimPath, disk);
      expect(launch).toEqual({ program: 'node', script: scriptPath });
      expect(launch).not.toHaveProperty('environment');
      expect(batchShimGiveUpDetailOf(shimPath, disk)).toBeNull();
    });

    // A `SET` that cannot be carried leaves no value of the chain's known, so a program held in a
    // variable is read from what the shim's own text sets it to.
    it('reads npm\'s _prog from its text, never an inherited one, when the first line sets a variable', () => {
      const lines = npmCmdShim(extensionlessTarget).split('\r\n');
      const callIndex = lines.indexOf('CALL :find_dp0');
      expect(callIndex).toBeGreaterThan(0);
      // The line cmd-shim 8.0.0 adds there for `#!/usr/bin/env -S NODE_NO_WARNINGS=1 node`.
      lines.splice(callIndex + 1, 0, '@SET NODE_NO_WARNINGS=1');
      const inheritedNode = 'C:\\old\\node.exe';
      const disk = { ...fakeDisk({ [shimPath]: lines.join('\r\n') }, [scriptPath, siblingNode, inheritedNode]), environment: { _prog: inheritedNode } };
      expect(directLaunchOfBatchShim(shimPath, disk)).toEqual({ program: siblingNode, script: scriptPath });
    });

    it('reads a wrapper\'s node variable from its text when a SET could not be carried', () => {
      const shim = `@echo off\r\nset /a COUNT=1\r\nset "NODE_EXE=node"\r\n"%NODE_EXE%" "%~dp0${extensionlessTarget}" %*\r\n`;
      const disk = { ...fakeDisk({ [shimPath]: shim }, [scriptPath]), environment: {} };
      expect(directLaunchOfBatchShim(shimPath, disk)).toEqual({ program: 'node', script: scriptPath });
    });

    it('refuses it when the shim sets NODE_PATH, because the script may read it', () => {
      const disk = fakeDisk({ [shimPath]: pnpmCmdShim(extensionlessTarget, { nodeScript: true, nodePath: NODE_PATH }) }, [scriptPath]);
      expect(directLaunchOfBatchShim(shimPath, disk)).toBeNull();
      expect(batchShimGiveUpDetailOf(shimPath, disk)).toEqual({ gaveUp: 'node_path' });
    });

    it('refuses it when the script is gone', () => {
      expect(batchShimGiveUpDetailOf(shimPath, fakeDisk({ [shimPath]: npmCmdShim(extensionlessTarget) }))).toEqual({ gaveUp: 'target_missing' });
    });

    it('refuses it when the shim passes an argument of its own after the script', () => {
      const disk = fakeDisk({ [shimPath]: `@echo off\r\nnode "%~dp0${extensionlessTarget}" run %*\r\n` }, [scriptPath]);
      expect(batchShimGiveUpDetailOf(shimPath, disk)).toEqual({ gaveUp: 'target_extensionless' });
    });

    // `yarn global add` writes an outer shim that calls the one in its global `node_modules\.bin`.
    it('starts it through an outer shim, with the node.exe beside the inner one', () => {
      const innerShimPath = path.join(directory, 'global', 'node_modules', '.bin', 'kilo.cmd');
      const innerScriptPath = path.join(directory, 'global', 'node_modules', '@kilocode', 'cli', 'bin', 'kilo');
      const innerNode = path.join(directory, 'global', 'node_modules', '.bin', 'node.exe');
      const files = {
        [shimPath]: '@"%~dp0\\global\\node_modules\\.bin\\kilo.cmd"   %*\r\n',
        [innerShimPath]: legacyNpmCmdShim('..\\@kilocode\\cli\\bin\\kilo'),
      };
      expect(directLaunchOfBatchShim(shimPath, fakeDisk(files, [innerScriptPath, siblingNode]))).toEqual({ program: 'node', script: innerScriptPath });
      expect(directLaunchOfBatchShim(shimPath, fakeDisk(files, [innerScriptPath, siblingNode, innerNode]))).toEqual({ program: innerNode, script: innerScriptPath });
    });
  });

  // Sentry DESKTOP-3Y again, on 0.60.0: `target_ps1` refused every launch past
  // cmd's typed budget on an install whose `claude.cmd` runs a `.ps1`.
  describe('a shim whose target is a PowerShell script', () => {
    const ps1Target = 'node_modules\\some-pkg\\bin\\tool.ps1';
    const scriptPath = path.join(directory, 'node_modules', 'some-pkg', 'bin', 'tool.ps1');
    const siblingPwsh = path.join(directory, 'pwsh.exe');
    const everythingBut = (missing: string) => (candidate: string): boolean => candidate !== missing;

    it.each([
      ['pnpm', pnpmPs1CmdShim(ps1Target)],
      ['npm (cmd-shim 8.0.0) for a pwsh shebang', npmCmdShim(ps1Target, { program: 'pwsh' })],
      ['npm (cmd-shim 9.0.2) for a pwsh shebang', npmCmdShim(ps1Target, { program: 'pwsh', cmdShimVersion: '9.0.2' })],
    ])('starts the pwsh that %s names, beside the shim when it is there', (_generator, shim) => {
      const noSibling = { readFile: () => shim, fileExists: everythingBut(siblingPwsh) };
      expect(directLaunchOfBatchShim(shimPath, noSibling)).toEqual({ program: 'pwsh', script: scriptPath });
      expect(batchShimGiveUpOf(shimPath, noSibling)).toBeNull();

      const withSibling = { readFile: () => shim, fileExists: () => true };
      expect(directLaunchOfBatchShim(shimPath, withSibling)).toEqual({ program: siblingPwsh, script: scriptPath });
    });

    // Before the unset was carried this read `own_variable` with `other`, the tags Sentry
    // DESKTOP-3Y recurred with on 0.72.0, at its empty `_PNPM_CODEPAGE`.
    it('starts the pwsh that pnpm 12 names in its non-ASCII shim, without ERRORLEVEL and without its own variables', () => {
      const shim = pnpm12NonAsciiPs1CmdShim(ps1Target);
      const noSibling = { readFile: () => shim, fileExists: everythingBut(siblingPwsh), environment: {} };
      expect(directLaunchOfBatchShim(shimPath, noSibling)).toEqual({ program: 'pwsh', script: scriptPath, unset: ['ERRORLEVEL'] });
      expect(batchShimGiveUpDetailOf(shimPath, noSibling)).toBeNull();

      const withSibling = { readFile: () => shim, fileExists: () => true, environment: {} };
      expect(directLaunchOfBatchShim(shimPath, withSibling)).toEqual({ program: siblingPwsh, script: scriptPath, unset: ['ERRORLEVEL'] });
    });

    it('carries the flags a shebang gave the program, which both generators write ahead of the script', () => {
      const shims = [
        pnpmPs1CmdShim(ps1Target, { programArguments: '-NoProfile' }),
        npmCmdShim(ps1Target, { program: 'pwsh', programArguments: '-NoProfile' }),
      ];
      for (const shim of shims) {
        expect(directLaunchOfBatchShim(shimPath, { readFile: () => shim, fileExists: everythingBut(siblingPwsh) }))
          .toEqual({ program: 'pwsh', programArguments: ['-NoProfile'], script: scriptPath });
      }
    });

    it('carries a hand-written trampoline\'s flags in order, its execution policy included', () => {
      const trampoline = powerShellTrampolineCmdShim('@powershell -NoProfile -ExecutionPolicy Bypass -File', 'claude.ps1');
      // A powershell.exe beside the shim is not the one a bare name starts.
      const launch = directLaunchOfBatchShim(shimPath, { readFile: () => trampoline, fileExists: () => true });
      expect(launch).toEqual({
        program: 'powershell',
        programArguments: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File'],
        script: path.join(directory, 'claude.ps1'),
      });
    });

    describe('handed to a PowerShell named by its full path', () => {
      const script = path.join(directory, 'claude.ps1');
      const windowsPowerShell = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
      const systemRootShim = powerShellTrampolineCmdShim(
        '"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -File',
        'claude.ps1',
      );

      it('starts a path written out literally', () => {
        const pwsh = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';
        const shim = powerShellTrampolineCmdShim(`@"${pwsh}" -NoProfile -File`, 'claude.ps1');
        expect(directLaunchOfBatchShim(shimPath, { readFile: () => shim, fileExists: () => true }))
          .toEqual({ program: pwsh, programArguments: ['-NoProfile', '-File'], script });
      });

      it('reads each %NAME% as cmd would, whatever the case of the name', () => {
        const dependencies = { readFile: () => systemRootShim, fileExists: () => true, environment: { SYSTEMROOT: 'C:\\Windows' } };
        expect(directLaunchOfBatchShim(shimPath, dependencies))
          .toEqual({ program: windowsPowerShell, programArguments: ['-NoProfile', '-File'], script });
      });

      it('refuses a name that is not set, and a file that is not there', () => {
        const unset = { readFile: () => systemRootShim, fileExists: () => true, environment: {} };
        expect(directLaunchOfBatchShim(shimPath, unset)).toBeNull();
        expect(batchShimGiveUpOf(shimPath, unset)).toBe('target_ps1');
        expect(batchShimGiveUpDetailOf(shimPath, unset)).toEqual({ gaveUp: 'target_ps1', ps1: 'program_not_full_path' });

        const missing = {
          readFile: () => systemRootShim,
          fileExists: (candidate: string): boolean => candidate !== windowsPowerShell,
          environment: { SystemRoot: 'C:\\Windows' },
        };
        expect(batchShimGiveUpOf(shimPath, missing)).toBe('target_ps1');
        expect(batchShimGiveUpDetailOf(shimPath, missing)).toEqual({ gaveUp: 'target_ps1', ps1: 'program_missing' });
      });

      it('refuses a path relative to wherever the shim is run from', () => {
        const shim = powerShellTrampolineCmdShim('"tools\\pwsh.exe" -File', 'claude.ps1');
        const dependencies = { readFile: () => shim, fileExists: () => true };
        expect(batchShimGiveUpOf(shimPath, dependencies)).toBe('target_ps1');
        expect(batchShimGiveUpDetailOf(shimPath, dependencies)).toEqual({ gaveUp: 'target_ps1', ps1: 'program_not_full_path' });
      });

      describe('with no environment passed', () => {
        afterEach(() => {
          vi.unstubAllEnvs();
        });

        it('reads a %NAME% in the program path from process.env', () => {
          vi.stubEnv('KANGENTIC_TEST_POWERSHELL_HOME', 'C:\\Tools');
          const shim = powerShellTrampolineCmdShim('"%KANGENTIC_TEST_POWERSHELL_HOME%\\pwsh.exe" -File', 'claude.ps1');
          expect(directLaunchOfBatchShim(shimPath, { readFile: () => shim, fileExists: () => true }))
            .toEqual({ program: 'C:\\Tools\\pwsh.exe', programArguments: ['-File'], script });
        });
      });

      it('refuses a program path that names no drive', () => {
        const noDriveShims = [
          systemRootShim,
          powerShellTrampolineCmdShim('"\\tools\\pwsh.exe" -File', 'claude.ps1'),
        ];
        for (const shim of noDriveShims) {
          const dependencies = { readFile: () => shim, fileExists: () => true, environment: { SystemRoot: '' } };
          expect(directLaunchOfBatchShim(shimPath, dependencies)).toBeNull();
          expect(batchShimGiveUpOf(shimPath, dependencies)).toBe('target_ps1');
          expect(batchShimGiveUpDetailOf(shimPath, dependencies)).toEqual({ gaveUp: 'target_ps1', ps1: 'program_not_full_path' });
        }
      });

      it('starts a program on a share, which is a full path', () => {
        const shim = powerShellTrampolineCmdShim('"\\\\server\\share\\pwsh.exe" -File', 'claude.ps1');
        expect(directLaunchOfBatchShim(shimPath, { readFile: () => shim, fileExists: () => true }))
          .toEqual({ program: '\\\\server\\share\\pwsh.exe', programArguments: ['-File'], script });
      });
    });

    it('reads through an outer shim to it, and looks for pwsh.exe beside the inner one', () => {
      const innerShimPath = path.join(directory, 'node_modules', '.bin', 'tool.cmd');
      const innerPwsh = path.join(directory, 'node_modules', '.bin', 'pwsh.exe');
      const dependencies = fakeDisk({
        [shimPath]: npmDirectCmdShim('node_modules\\.bin\\tool.cmd'),
        [innerShimPath]: pnpmPs1CmdShim('..\\some-pkg\\bin\\tool.ps1'),
        [innerPwsh]: '',
        [scriptPath]: '',
      });
      expect(directLaunchOfBatchShim(shimPath, dependencies)).toEqual({ program: innerPwsh, script: scriptPath });
    });

    describe('behind an outer shim of its own', () => {
      const innerShimPath = path.join(directory, 'node_modules', '.bin', 'tool.cmd');

      it('gives up as node_path when the outer shim sets NODE_PATH', () => {
        const dependencies = fakeDisk({
          [shimPath]: pnpmCmdShim('node_modules\\.bin\\tool.cmd', { nodeScript: false, nodePath: 'C:\\Users\\dev\\pnpm\\node_modules' }),
          [innerShimPath]: pnpmPs1CmdShim('..\\some-pkg\\bin\\tool.ps1'),
          [scriptPath]: '',
        });
        expect(directLaunchOfBatchShim(shimPath, dependencies)).toBeNull();
        expect(batchShimGiveUpOf(shimPath, dependencies)).toBe('node_path');
      });

      it('carries a variable the outer shim sets into the inner shim\'s PowerShell start', () => {
        const outerShim = [
          '@echo off',
          'set ANTHROPIC_BASE_URL=https://proxy.invalid',
          '"%~dp0node_modules\\.bin\\tool.cmd" %*',
          '',
        ].join('\r\n');
        const dependencies = fakeDisk({
          [shimPath]: outerShim,
          [innerShimPath]: pnpmPs1CmdShim('..\\some-pkg\\bin\\tool.ps1'),
          [scriptPath]: '',
        });
        expect(directLaunchOfBatchShim(shimPath, dependencies)).toEqual({
          program: 'pwsh',
          script: scriptPath,
          environment: { ANTHROPIC_BASE_URL: 'https://proxy.invalid' },
        });
      });

      it('gives up as target_ps1 when the outer shim sets a variable it cannot carry, which a direct start would drop', () => {
        const outerShim = [
          '@echo off',
          'set /p ANTHROPIC_BASE_URL=Endpoint: ',
          '"%~dp0node_modules\\.bin\\tool.cmd" %*',
          '',
        ].join('\r\n');
        const dependencies = fakeDisk({
          [shimPath]: outerShim,
          [innerShimPath]: pnpmPs1CmdShim('..\\some-pkg\\bin\\tool.ps1'),
          [scriptPath]: '',
        });
        expect(directLaunchOfBatchShim(shimPath, dependencies)).toBeNull();
        expect(batchShimGiveUpOf(shimPath, dependencies)).toBe('target_ps1');
        expect(batchShimGiveUpDetailOf(shimPath, dependencies)).toEqual({
          gaveUp: 'target_ps1',
          ps1: 'own_variable',
          variable: 'switch',
          variableName: 'other',
        });
      });
    });

    it('names the shape of a script called with no program before it names NODE_PATH', () => {
      const shim = '@SET "NODE_PATH=C:\\mock\\node_modules"\r\n' + npmDirectCmdShim(ps1Target);
      const dependencies = { readFile: () => shim, fileExists: () => true };
      expect(batchShimGiveUpOf(shimPath, dependencies)).toBe('target_ps1');
      expect(batchShimGiveUpDetailOf(shimPath, dependencies)).toEqual({ gaveUp: 'target_ps1', ps1: 'no_program' });
    });

    it('starts a target whose extension is upper case as any other', () => {
      const shim = pnpmPs1CmdShim('node_modules\\some-pkg\\bin\\Tool.PS1');
      const upperCaseScript = path.join(directory, 'node_modules', 'some-pkg', 'bin', 'Tool.PS1');
      expect(directLaunchOfBatchShim(shimPath, { readFile: () => shim, fileExists: everythingBut(siblingPwsh) }))
        .toEqual({ program: 'pwsh', script: upperCaseScript });
    });

    it('carries a flag holding a dot or a colon as written', () => {
      const shim = powerShellTrampolineCmdShim('@powershell -Version 5.1 -ExecutionPolicy:Bypass -File', 'claude.ps1');
      expect(directLaunchOfBatchShim(shimPath, { readFile: () => shim, fileExists: () => true })).toEqual({
        program: 'powershell',
        programArguments: ['-Version', '5.1', '-ExecutionPolicy:Bypass', '-File'],
        script: path.join(directory, 'claude.ps1'),
      });
    });

    it('skips a line that names the script without passing the arguments on, and starts the real one', () => {
      const shim = [
        '@echo off',
        'if not exist "%~dp0claude.ps1" exit /b 1',
        'powershell -NoProfile -File "%~dp0claude.ps1" %*',
        '',
      ].join('\r\n');
      expect(directLaunchOfBatchShim(shimPath, { readFile: () => shim, fileExists: () => true })).toEqual({
        program: 'powershell',
        programArguments: ['-NoProfile', '-File'],
        script: path.join(directory, 'claude.ps1'),
      });
    });

    it('lets a parenthesis end the command before the program, and reads %~dp0pwsh.exe as the one beside the shim', () => {
      const shim = [
        '@echo off',
        'if exist "%~dp0pwsh.exe" ( "%~dp0pwsh.exe" -File "%~dp0claude.ps1" %*',
        ') else ( pwsh -File "%~dp0claude.ps1" %*',
        ')',
        '',
      ].join('\r\n');
      const claudeScript = path.join(directory, 'claude.ps1');
      expect(directLaunchOfBatchShim(shimPath, { readFile: () => shim, fileExists: everythingBut(siblingPwsh) }))
        .toEqual({ program: 'pwsh', programArguments: ['-File'], script: claudeScript });
      expect(directLaunchOfBatchShim(shimPath, { readFile: () => shim, fileExists: () => true }))
        .toEqual({ program: siblingPwsh, programArguments: ['-File'], script: claudeScript });
    });

    describe('that names only the pwsh.exe beside it, with no separator after %~dp0', () => {
      const shim = powerShellTrampolineCmdShim('@"%~dp0pwsh.exe" -NoProfile -File', 'claude.ps1');

      it('starts it when it is there', () => {
        expect(directLaunchOfBatchShim(shimPath, { readFile: () => shim, fileExists: () => true })).toEqual({
          program: siblingPwsh,
          programArguments: ['-NoProfile', '-File'],
          script: path.join(directory, 'claude.ps1'),
        });
      });

      it('refuses it when it is not, since the shim names no bare program to fall back to', () => {
        const dependencies = { readFile: () => shim, fileExists: everythingBut(siblingPwsh) };
        expect(directLaunchOfBatchShim(shimPath, dependencies)).toBeNull();
        expect(batchShimGiveUpOf(shimPath, dependencies)).toBe('target_ps1');
        expect(batchShimGiveUpDetailOf(shimPath, dependencies)).toEqual({ gaveUp: 'target_ps1', ps1: 'program_missing' });
      });
    });

    const trampolineLine = '@powershell -NoProfile -File "%~dp0claude.ps1"';
    it.each([
      ['calls the script with no program, as npm does for one with no shebang', npmDirectCmdShim(ps1Target), 'no_program'],
      // Scoop's shim picks this way too, but around an absolute path, so it reads
      // as `unparsed` before it gets here (the `parseNpmShimTarget` case below).
      [
        'picks pwsh or powershell when it runs',
        [
          '@echo off',
          'where /q pwsh.exe',
          'if %errorlevel% equ 0 (',
          '    pwsh -noprofile -file "%~dp0claude.ps1" %*',
          ') else (',
          '    powershell -noprofile -file "%~dp0claude.ps1" %*',
          ')',
          '',
        ].join('\r\n'),
        'two_starts',
      ],
      ['gives its PowerShell a flag that is not a plain word', powerShellTrampolineCmdShim('@powershell -WindowStyle "Hidden" -File', 'claude.ps1'), 'unquotable_flag'],
      ['adds an argument of its own after the script', ['@echo off', `${trampolineLine} --verbose %*`, ''].join('\r\n'), 'after_script'],
      ['gives its PowerShell a flag that starts with a slash, which Git Bash would rewrite into a path', powerShellTrampolineCmdShim('@powershell /NoProfile -File', 'claude.ps1'), 'unquotable_flag'],
      [
        'starts the same program with different flags on two lines',
        [
          '@echo off',
          'if defined CI (',
          '  pwsh -NoProfile -File "%~dp0claude.ps1" %*',
          ') else (',
          '  pwsh -File "%~dp0claude.ps1" %*',
          ')',
          '',
        ].join('\r\n'),
        'two_starts',
      ],
      [
        'names different program paths on two lines',
        [
          '@echo off',
          'if exist "C:\\a\\pwsh.exe" (',
          '  "C:\\a\\pwsh.exe" -File "%~dp0claude.ps1" %*',
          ') else (',
          '  "C:\\b\\pwsh.exe" -File "%~dp0claude.ps1" %*',
          ')',
          '',
        ].join('\r\n'),
        'two_starts',
      ],
      ['names the script only where it never passes the arguments on', ['@echo off', trampolineLine, ''].join('\r\n'), 'no_start_line'],
      [
        'runs a second command after the arguments on one start line, beside a clean one',
        [
          '@echo off',
          'if defined CI (',
          '  powershell -NoProfile -File "%~dp0claude.ps1" %*',
          ') else (',
          '  powershell -NoProfile -File "%~dp0claude.ps1" %* & echo done',
          ')',
          '',
        ].join('\r\n'),
        'after_script',
      ],
      ['puts the script inside an open quote', powerShellTrampolineCmdShim('@powershell -Command "echo', 'claude.ps1'), 'inside_quotes'],
      [
        'holds its program in a variable it never sets, beside a clean start line',
        [
          '@echo off',
          'if defined PWSH (',
          '  "%PWSH%" -File "%~dp0claude.ps1" %*',
          ') else (',
          '  pwsh -File "%~dp0claude.ps1" %*',
          ')',
          '',
        ].join('\r\n'),
        'unset_variable',
      ],
    ])('still refuses a shim that %s, and names which refusal it was', (_label, shim, refusal) => {
      const dependencies = { readFile: () => shim, fileExists: () => true };
      expect(directLaunchOfBatchShim(shimPath, dependencies)).toBeNull();
      expect(batchShimGiveUpOf(shimPath, dependencies)).toBe('target_ps1');
      expect(batchShimGiveUpDetailOf(shimPath, dependencies)).toEqual({ gaveUp: 'target_ps1', ps1: refusal });
    });

    describe('that sets a variable of its own (Sentry DESKTOP-3Y on 0.66.0)', () => {
      const claudeScript = path.join(directory, 'claude.ps1');
      const shimFolder = `${directory}${path.sep}`;

      /** The shim's lines around its start, read against `environment` as what it inherits. */
      function dependenciesOf(lines: string[], environment: Record<string, string> = {}) {
        const shim = ['@echo off', ...lines, ''].join('\r\n');
        return { readFile: () => shim, fileExists: () => true, environment };
      }

      // A bare `"%dp0%\claude.ps1" %*` with no program in front is `no_program`, so
      // the shape that resolves hands the script to a PowerShell.
      it('carries a quoted SET into the PowerShell start of a shim that names its folder as dp0', () => {
        const dependencies = dependenciesOf(['SET dp0=%~dp0', 'SET "FOO=bar"', 'powershell -NoProfile -File "%dp0%\\claude.ps1" %*']);
        expect(directLaunchOfBatchShim(shimPath, dependencies)).toEqual({
          program: 'powershell',
          programArguments: ['-NoProfile', '-File'],
          script: claudeScript,
          environment: { FOO: 'bar' },
        });
        expect(batchShimGiveUpDetailOf(shimPath, dependencies)).toBeNull();
      });

      it('carries a PATH prepend built from the shim folder, expanded, in the inherited spelling', () => {
        const dependencies = dependenciesOf(['SET "PATH=%~dp0bin;%PATH%"', `${trampolineLine} %*`], { Path: 'C:\\Windows' });
        expect(directLaunchOfBatchShim(shimPath, dependencies)?.environment).toEqual({ Path: `${shimFolder}bin;C:\\Windows` });
      });

      it('reads a reference to an earlier SET of the chain, and %dp0% and %% as cmd does', () => {
        const dependencies = dependenciesOf(['set "ROOT=%dp0%tools"', 'set "CFG=%ROOT%\\cfg 100%%"', `${trampolineLine} %*`]);
        expect(directLaunchOfBatchShim(shimPath, dependencies)?.environment).toEqual({
          ROOT: `${shimFolder}tools`,
          CFG: `${shimFolder}tools\\cfg 100%`,
        });
      });

      it('keeps a bare SET value exactly, trailing space included, up to the ampersand', () => {
        const dependencies = dependenciesOf(['echo x & set FOO=1 & echo y', `${trampolineLine} %*`]);
        expect(directLaunchOfBatchShim(shimPath, dependencies)?.environment).toEqual({ FOO: '1 ' });
      });

      it.each([
        ['a quoted set behind an echo-off at sign', '@set "FOO=1"', { FOO: '1' }],
        ['a set in upper case', 'SET foo=1', { foo: '1' }],
        ['a name with a character outside letters, digits and underscore', 'set "MY-VAR=1"', { 'MY-VAR': '1' }],
      ])('carries %s', (_label, setLine, environment) => {
        expect(directLaunchOfBatchShim(shimPath, dependenciesOf([setLine, `${trampolineLine} %*`]))?.environment).toEqual(environment);
      });

      it('ignores a SET after the start, which runs once the program has exited', () => {
        const dependencies = dependenciesOf([`${trampolineLine} %*`, 'set /a CODE=%ERRORLEVEL%']);
        expect(directLaunchOfBatchShim(shimPath, dependencies)).toEqual({
          program: 'powershell',
          programArguments: ['-NoProfile', '-File'],
          script: claudeScript,
        });
      });

      it('drops what an ENDLOCAL before the start takes back', () => {
        const dependencies = dependenciesOf(['setlocal', 'set "FOO=1"', 'endlocal', 'set "BAR=2"', `${trampolineLine} %*`]);
        expect(directLaunchOfBatchShim(shimPath, dependencies)?.environment).toEqual({ BAR: '2' });
      });

      it.each([
        ['a set /p prompt', ['set /p FOO=x'], 'switch', 'other'],
        ['a set /a sum', ['set /a FOO=1'], 'switch', 'other'],
        ['a set inside a parenthesized block', ['if defined CI (set FOO=1)'], 'conditional', 'other'],
        ['a set inside a block over several lines', ['if defined CI (', '  set "FOO=1"', ')'], 'conditional', 'other'],
        ['a set guarded by an if with no parentheses', ['if defined CI set "FOO=1"'], 'conditional', 'other'],
        ['a set after an if on its line', ['if defined CI echo x & set "FOO=1"'], 'conditional', 'other'],
        ['a set straight after a pipe character', ['ver >nul ||set FOO=1'], 'conditional', 'other'],
        ['a set after a goto', ['goto start', ':start', 'set "FOO=1"'], 'conditional', 'other'],
        ['a set after a label', [':start', 'set "FOO=1"'], 'conditional', 'other'],
        ['a set after a call to a label', ['call :setup', 'set "FOO=1"'], 'conditional', 'other'],
        ['a set after an exit', ['if not exist "%~dp0claude.ps1" exit /b 1', 'set "FOO=1"'], 'conditional', 'other'],
        ['a delayed-expansion value', ['set "FOO=!BAR!"'], 'delayed_expansion', 'other'],
        ['a reference to a name set nowhere', ['set "FOO=%NOT_SET_ANYWHERE%"'], 'unresolved_reference', 'other'],
        ['a reference to an argument', ['set "FOO=%1"'], 'unresolved_reference', 'other'],
        ['a substitution', ['set "PATH=%PATH:;C:\\old=%"'], 'unresolved_reference', 'path'],
        ['an empty PATH, which would take it from the shell too', ['set PATH='], 'empty_value', 'path'],
        ['an empty quoted ComSpec', ['set "ComSpec="'], 'empty_value', 'other'],
        ['an empty SystemRoot', ['set SystemRoot='], 'empty_value', 'other'],
        ['an empty quoted windir', ['set "windir="'], 'empty_value', 'other'],
        ['an empty comspec in lower case', ['set comspec='], 'empty_value', 'other'],
        // The name is read before the value, so the redirection in the bare value is not what is named.
        ['an odd name with a redirection in its bare value', ['set %X%=a>b'], 'odd_name', 'other'],
        ['an empty value in a block, which may not run', ['if defined CI (set FOO=)'], 'conditional', 'other'],
        ['a caret in the value', ['set FOO=a^&b'], 'caret_or_quote', 'other'],
        ['a PATH prepend inside a block', ['if exist "%~dp0bin" (', '  set "PATH=%~dp0bin;%PATH%"', ')'], 'conditional', 'path'],
        ['a set after a conditional operator', ['ver >nul && set FOO=1'], 'conditional', 'other'],
        ['a set a for loop runs', ['for %%f in (a) do set "FOO=%%f"'], 'conditional', 'other'],
        ['a set on the left of a pipe', ['set FOO=1 | more'], 'pipe', 'other'],
        ['an unset on the left of a pipe', ['set FOO= | more'], 'pipe', 'other'],
        ['a quote inside a bare value', ['set FOO=a"b'], 'caret_or_quote', 'other'],
        ['a bare value with a redirection', ['set FOO=1>nul'], 'redirect', 'other'],
        ['a bare value with a spaced redirection', ['set FOO=1 2>nul'], 'redirect', 'other'],
        ['a name with a percent sign', ['set "%X%=1"'], 'odd_name', 'other'],
        ['a name with a bang', ['set "A!B=1"'], 'odd_name', 'other'],
        ['an odd name with an empty value', ['set "%X%="'], 'odd_name', 'other'],
        ['a set behind a call', ['call set "FOO=1"'], 'embedded_set', 'other'],
        ['a set with its switch glued to the command', ['set/a FOO=1'], 'switch', 'other'],
        ['a dp0 set to something other than the shim folder', ['set "dp0=D:\\other\\"'], 'dp0_reassigned', 'other'],
        // cmd never runs this SET, so carrying it would set what the shim does not.
        ['a set a goto jumps over', ['goto start', 'set "FOO=1"', ':start'], 'conditional', 'other'],
        ['a set a goto behind an if may jump over', ['if defined CI goto start', 'set "FOO=1"', ':start'], 'conditional', 'other'],
        // Read as a block, the value would be carried cut off at the parenthesis.
        ['a bare value holding a parenthesis', ['set PATH=C:\\Program Files (x86)\\tools'], 'paren_cut', 'path'],
      ])('refuses a shim with %s, naming its shape', (_label, setLines, variable, variableName) => {
        const dependencies = dependenciesOf([...setLines, `${trampolineLine} %*`], { PATH: 'C:\\Windows' });
        expect(directLaunchOfBatchShim(shimPath, dependencies)).toBeNull();
        expect(batchShimGiveUpDetailOf(shimPath, dependencies)).toEqual({ gaveUp: 'target_ps1', ps1: 'own_variable', variable, variableName });
      });

      it('refuses a reference to a generator variable that is not a user value', () => {
        const dependencies = dependenciesOf(['set "X=%PATHEXT%"', `${trampolineLine} %*`], { PATHEXT: '.COM;.EXE' });
        expect(directLaunchOfBatchShim(shimPath, dependencies)).toBeNull();
        expect(batchShimGiveUpDetailOf(shimPath, dependencies)).toEqual({
          gaveUp: 'target_ps1',
          ps1: 'own_variable',
          variable: 'unresolved_reference',
          variableName: 'other',
        });
      });

      it('refuses a set in a label body that sits after the start, reached by a call before it', () => {
        const dependencies = dependenciesOf([
          'call :setenv',
          `${trampolineLine} %*`,
          'exit /b',
          ':setenv',
          'set "ANTHROPIC_BASE_URL=http://proxy.invalid"',
        ]);
        expect(directLaunchOfBatchShim(shimPath, dependencies)).toBeNull();
        expect(batchShimGiveUpDetailOf(shimPath, dependencies)).toEqual({
          gaveUp: 'target_ps1',
          ps1: 'own_variable',
          variable: 'conditional',
          variableName: 'other',
        });
      });

      it('carries a quoted value that holds a greater-than sign', () => {
        const dependencies = dependenciesOf(['set "FOO=a>b"', `${trampolineLine} %*`]);
        expect(directLaunchOfBatchShim(shimPath, dependencies)?.environment).toEqual({ FOO: 'a>b' });
      });

      it('reads parentheses and an ampersand inside quotes as text, not as a block or a second command', () => {
        const dependencies = dependenciesOf(['title "Claude (work"', 'set "TOOLS=C:\\Program Files (x86)\\R&D"', `${trampolineLine} %*`]);
        expect(directLaunchOfBatchShim(shimPath, dependencies)?.environment).toEqual({ TOOLS: 'C:\\Program Files (x86)\\R&D' });
      });

      it('carries a SET that follows a block that has closed', () => {
        const dependencies = dependenciesOf(['if not exist "%~dp0logs" (', '  mkdir "%~dp0logs"', ')', 'set "FOO=1"', `${trampolineLine} %*`]);
        expect(directLaunchOfBatchShim(shimPath, dependencies)?.environment).toEqual({ FOO: '1' });
      });

      it('neither carries nor refuses a SET that is commented out', () => {
        const dependencies = dependenciesOf([
          'rem set "ANTHROPIC_BASE_URL=https://old.invalid"',
          ':: set /a COUNT=1',
          'echo ready & rem set BAR=1',
          'set "FOO=1"',
          `${trampolineLine} %*`,
        ]);
        expect(directLaunchOfBatchShim(shimPath, dependencies)?.environment).toEqual({ FOO: '1' });
      });

      it('carries a set made on the start line before the start', () => {
        const dependencies = dependenciesOf(['set "X=1" & powershell -NoProfile -File "%~dp0claude.ps1" %*']);
        expect(directLaunchOfBatchShim(shimPath, dependencies)?.environment).toEqual({ X: '1' });
      });

      it('reads each line against the variables as the line began, so a same-line reference sees the inherited value', () => {
        const lines = ['set FOO=1 & set BAR=%FOO%', `${trampolineLine} %*`];
        const refused = dependenciesOf(lines);
        expect(directLaunchOfBatchShim(shimPath, refused)).toBeNull();
        expect(batchShimGiveUpDetailOf(shimPath, refused)).toEqual({
          gaveUp: 'target_ps1',
          ps1: 'own_variable',
          variable: 'unresolved_reference',
          variableName: 'other',
        });
        const inherited = dependenciesOf(lines, { FOO: 'old' });
        expect(directLaunchOfBatchShim(shimPath, inherited)?.environment).toEqual({ FOO: '1 ', BAR: 'old' });
      });

      it('lets a value set earlier in the chain win over the inherited one on a later line', () => {
        const dependencies = dependenciesOf(['set "FOO=new"', 'set "BAR=%FOO%"', `${trampolineLine} %*`], { FOO: 'old' });
        expect(directLaunchOfBatchShim(shimPath, dependencies)?.environment).toEqual({ FOO: 'new', BAR: 'new' });
      });

      it('keeps one entry, under the first spelling, when a name is set again in another case', () => {
        const dependencies = dependenciesOf(['set "FOO=1"', 'set "foo=2"', `${trampolineLine} %*`]);
        expect(directLaunchOfBatchShim(shimPath, dependencies)?.environment).toEqual({ FOO: '2' });
      });

      it('ignores a set after the start even when a label follows it with no jump before the start', () => {
        const dependencies = dependenciesOf([`${trampolineLine} %*`, 'exit /b', ':later', 'set "FOO=1"']);
        const launch = directLaunchOfBatchShim(shimPath, dependencies);
        expect(launch).not.toBeNull();
        expect(launch).not.toHaveProperty('environment');
      });

      // Sentry DESKTOP-3Y on 0.72.0: a top-level empty value read `other` and refused every
      // long-prompt launch. The shim unsets the variable for what it starts, so a direct start does too.
      describe('that unsets a variable with an empty value', () => {
        it('starts PowerShell directly without the variable, as the shim would', () => {
          const dependencies = dependenciesOf(['SET dp0=%~dp0', 'SET NAME=', 'pwsh -NoProfile -File "%dp0%\\claude.ps1" %*'], { NAME: 'inherited' });
          expect(directLaunchOfBatchShim(shimPath, dependencies)).toEqual({
            program: 'pwsh',
            programArguments: ['-NoProfile', '-File'],
            script: claudeScript,
            unset: ['NAME'],
          });
          expect(batchShimGiveUpDetailOf(shimPath, dependencies)).toBeNull();
        });

        // This shim names no program in front of its script, so cmd hands the script to the `.ps1`
        // file association, which Kangentic cannot name. The reader gets past the unset and stops there.
        it('reads the script with no program after the unset as no_program, not as the unset', () => {
          const dependencies = dependenciesOf(['SET dp0=%~dp0', 'SET NAME=', '"%dp0%\\claude.ps1" %*']);
          expect(directLaunchOfBatchShim(shimPath, dependencies)).toBeNull();
          expect(batchShimGiveUpDetailOf(shimPath, dependencies)).toEqual({ gaveUp: 'target_ps1', ps1: 'no_program' });
        });

        it('carries the quoted form and keeps the spelling the inherited environment gives the name', () => {
          const dependencies = dependenciesOf(['set "name="', `${trampolineLine} %*`], { Name: 'inherited' });
          expect(directLaunchOfBatchShim(shimPath, dependencies)?.unset).toEqual(['Name']);
        });

        it('lets the last of a set and an unset of one name win, in either order and any case', () => {
          const setThenUnset = directLaunchOfBatchShim(shimPath, dependenciesOf(['set "FOO=1"', 'set foo=', `${trampolineLine} %*`]));
          expect(setThenUnset).not.toHaveProperty('environment');
          expect(setThenUnset?.unset).toEqual(['foo']);

          const unsetThenSet = directLaunchOfBatchShim(shimPath, dependenciesOf(['set FOO=', 'set "foo=2"', `${trampolineLine} %*`]));
          expect(unsetThenSet?.environment).toEqual({ foo: '2' });
          expect(unsetThenSet).not.toHaveProperty('unset');
        });

        it('refuses a reference to a name the chain unset rather than read the inherited value', () => {
          const dependencies = dependenciesOf(['set FOO=', 'set "BAR=%FOO%"', `${trampolineLine} %*`], { FOO: 'inherited' });
          expect(directLaunchOfBatchShim(shimPath, dependencies)).toBeNull();
          expect(batchShimGiveUpDetailOf(shimPath, dependencies)).toEqual({
            gaveUp: 'target_ps1',
            ps1: 'own_variable',
            variable: 'unresolved_reference',
            variableName: 'other',
          });
        });

        it('drops an unset that an ENDLOCAL before the start takes back', () => {
          const launch = directLaunchOfBatchShim(shimPath, dependenciesOf(['setlocal', 'set FOO=', 'endlocal', `${trampolineLine} %*`]));
          expect(launch).not.toBeNull();
          expect(launch).not.toHaveProperty('unset');
        });

        it('keeps an unset made before a SETLOCAL through the ENDLOCAL, though a SET of the name ran between', () => {
          const lines = ['set FOO=', 'setlocal', 'set FOO=1', 'endlocal', `${trampolineLine} %*`];
          const launch = directLaunchOfBatchShim(shimPath, dependenciesOf(lines));
          expect(launch?.unset).toEqual(['FOO']);
          expect(launch).not.toHaveProperty('environment');
        });
      });

      // The start sits behind a jump here, so a SET after it is judged as one a label may reach.
      // A generator's own exit-code variable is set there by pnpm's shim, and is not a user value.
      it('ignores pnpm\'s exit-code SET after the start, behind a jump before it, but refuses a user SET there', () => {
        const generatorLines = ['goto start', ':start', `${trampolineLine} %*`, '@SET "_PNPM_EXIT_CODE=%ERRORLEVEL%"'];
        expect(directLaunchOfBatchShim(shimPath, dependenciesOf(generatorLines))).not.toBeNull();

        const userLines = ['goto start', ':start', `${trampolineLine} %*`, 'set "FOO=1"'];
        const refused = dependenciesOf(userLines);
        expect(directLaunchOfBatchShim(shimPath, refused)).toBeNull();
        expect(batchShimGiveUpDetailOf(shimPath, refused)).toEqual({
          gaveUp: 'target_ps1',
          ps1: 'own_variable',
          variable: 'conditional',
          variableName: 'other',
        });
      });

      describe('under a target that is not a .ps1', () => {
        const exePath = path.join(directory, 'bin', 'claude.exe');
        const scriptPath = path.join(directory, 'cli.js');

        it('carries the set into a native program', () => {
          const dependencies = dependenciesOf(['set "FOO=1"', '"%~dp0\\bin\\claude.exe" %*']);
          expect(directLaunchOfBatchShim(shimPath, dependencies)).toEqual({
            program: exePath,
            script: null,
            environment: { FOO: '1' },
          });
        });

        it('carries the set into a Node script', () => {
          const dependencies = dependenciesOf(['set "FOO=1"', 'node "%~dp0\\cli.js" %*']);
          const launch = directLaunchOfBatchShim(shimPath, dependencies);
          expect(launch?.script).toBe(scriptPath);
          expect(launch?.environment).toEqual({ FOO: '1' });
        });

        it('starts a native program without what it cannot carry, and refuses nothing', () => {
          const dependencies = dependenciesOf(['set /a FOO=1', '"%~dp0\\bin\\claude.exe" %*']);
          const launch = directLaunchOfBatchShim(shimPath, dependencies);
          expect(launch).toEqual({ program: exePath, script: null });
          expect(launch).not.toHaveProperty('environment');
        });
      });

      // The two shims below are the published generator texts (see the headers in
      // tests/fixtures/npm-shim-fixtures.ts) with one user line added. They stand in for a live
      // capture of the reporting user's shim, which is not available.
      describe('over a published generator text with one user line added', () => {
        it('carries a user SET placed after pnpm\'s SETLOCAL', () => {
          const [firstLine, ...rest] = pnpmPs1CmdShim(ps1Target).split('\r\n');
          expect(firstLine).toBe('@SETLOCAL');
          const shim = [firstLine, '@SET "ANTHROPIC_BASE_URL=https://proxy.invalid"', ...rest].join('\r\n');
          const launch = directLaunchOfBatchShim(shimPath, { readFile: () => shim, fileExists: () => true, environment: {} });
          expect(launch?.environment).toEqual({ ANTHROPIC_BASE_URL: 'https://proxy.invalid' });
        });

        it('refuses a user SET placed after npm\'s find_dp0 call, since npm\'s shim jumps first', () => {
          const lines = npmCmdShim(ps1Target, { program: 'pwsh' }).split('\r\n');
          const callIndex = lines.indexOf('CALL :find_dp0');
          expect(callIndex).toBeGreaterThan(0);
          lines.splice(callIndex + 1, 0, 'SET "ANTHROPIC_BASE_URL=https://proxy.invalid"');
          const shim = lines.join('\r\n');
          const dependencies = { readFile: () => shim, fileExists: () => true, environment: {} };
          expect(directLaunchOfBatchShim(shimPath, dependencies)).toBeNull();
          expect(batchShimGiveUpDetailOf(shimPath, dependencies)).toEqual({
            gaveUp: 'target_ps1',
            ps1: 'own_variable',
            variable: 'conditional',
            variableName: 'other',
          });
        });
      });

      describe.runIf(process.platform === 'win32')('with the shim in a drive root or named with forward slashes', () => {
        it('reads the folder of a drive-root shim with one backslash after the drive', () => {
          const shim = ['@echo off', 'set "PATH=%~dp0bin;%PATH%"', `${trampolineLine} %*`, ''].join('\r\n');
          const launch = directLaunchOfBatchShim('C:\\claude.cmd', {
            readFile: () => shim,
            fileExists: () => true,
            environment: { Path: 'C:\\Windows' },
          });
          expect(launch?.environment).toEqual({ Path: 'C:\\bin;C:\\Windows' });
        });

        it('reads a forward-slash shim path as backslashes in the folder', () => {
          const shim = ['@echo off', 'set "HERE=%~dp0"', `${trampolineLine} %*`, ''].join('\r\n');
          const launch = directLaunchOfBatchShim('C:/tools/claude.cmd', {
            readFile: () => shim,
            fileExists: () => true,
            environment: {},
          });
          expect(launch?.environment).toEqual({ HERE: 'C:\\tools\\' });
        });
      });

      it('reads the generator\'s own SETs inside blocks as before, carrying nothing', () => {
        const dependencies = { readFile: () => pnpmPs1CmdShim(ps1Target), fileExists: () => true, environment: {} };
        const launch = directLaunchOfBatchShim(shimPath, dependencies);
        expect(launch).not.toBeNull();
        expect(launch).not.toHaveProperty('environment');
      });
    });

    it('refuses one behind a shim that sets NODE_PATH, since the script may start node', () => {
      const shim = pnpmPs1CmdShim(ps1Target, { nodePath: 'C:\\Users\\dev\\AppData\\Local\\pnpm\\global\\5\\node_modules\\.pnpm\\node_modules' });
      const dependencies = { readFile: () => shim, fileExists: () => true };
      expect(directLaunchOfBatchShim(shimPath, dependencies)).toBeNull();
      expect(batchShimGiveUpOf(shimPath, dependencies)).toBe('node_path');
    });
  });

  describe('a shim whose target is another shim', () => {
    // A global bin that calls the package's `node_modules\.bin\<name>.cmd`.
    const innerShimPath = path.join(directory, 'node_modules', '.bin', 'claude.cmd');
    const innerTarget = '..\\@anthropic-ai\\claude-code\\cli.js';
    const scriptPath = path.join(directory, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js');
    const innerSiblingNode = path.join(directory, 'node_modules', '.bin', 'node.exe');

    function filesOf(files: Record<string, string>): ReturnType<typeof fakeDisk> {
      return fakeDisk(files, [scriptPath]);
    }

    it.each([
      ['npm', npmDirectCmdShim('node_modules\\.bin\\claude.cmd')],
      ['pnpm', pnpmCmdShim('node_modules\\.bin\\claude.cmd', { nodeScript: false })],
    ])('starts what the inner shim starts, under an outer %s shim', (_manager, outerShim) => {
      const dependencies = filesOf({ [shimPath]: outerShim, [innerShimPath]: npmCmdShim(innerTarget) });
      expect(directLaunchOfBatchShim(shimPath, dependencies)).toEqual({ program: 'node', script: scriptPath });
      expect(batchShimGiveUpOf(shimPath, dependencies)).toBeNull();
    });

    it('prefers the node.exe beside the inner shim, which is the one that runs node', () => {
      const dependencies = filesOf({
        [shimPath]: npmDirectCmdShim('node_modules\\.bin\\claude.cmd'),
        [innerShimPath]: npmCmdShim(innerTarget),
        [innerSiblingNode]: '',
      });
      expect(directLaunchOfBatchShim(shimPath, dependencies)).toEqual({ program: innerSiblingNode, script: scriptPath });
    });

    it('carries an unset the outer shim made through to the launch of the inner shim', () => {
      const [firstLine, ...rest] = npmDirectCmdShim('node_modules\\.bin\\claude.cmd').split('\r\n');
      const outerShim = [firstLine, 'SET FOO=', ...rest].join('\r\n');
      const dependencies = filesOf({ [shimPath]: outerShim, [innerShimPath]: npmCmdShim(innerTarget) });
      expect(directLaunchOfBatchShim(shimPath, dependencies)).toEqual({ program: 'node', script: scriptPath, unset: ['FOO'] });
    });

    it('starts a native program at the end of the chain directly', () => {
      const exePath = path.join(directory, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
      const dependencies = filesOf({
        [shimPath]: npmDirectCmdShim('node_modules\\.bin\\claude.cmd'),
        [innerShimPath]: npmCmdShim('..\\@anthropic-ai\\claude-code\\bin\\claude.exe'),
        [exePath]: '',
      });
      expect(directLaunchOfBatchShim(shimPath, dependencies)).toEqual({ program: exePath, script: null });
    });

    it('refuses a Node script when any shim of the chain sets NODE_PATH', () => {
      const dependencies = filesOf({
        [shimPath]: pnpmCmdShim('node_modules\\.bin\\claude.cmd', { nodeScript: false, nodePath: 'C:\\Users\\dev\\pnpm\\node_modules' }),
        [innerShimPath]: npmCmdShim(innerTarget),
      });
      expect(directLaunchOfBatchShim(shimPath, dependencies)).toBeNull();
      expect(batchShimGiveUpOf(shimPath, dependencies)).toBe('node_path');
    });

    it('follows an inner shim that is a .bat file', () => {
      const innerBatPath = path.join(directory, 'node_modules', '.bin', 'claude.bat');
      const dependencies = filesOf({
        [shimPath]: npmDirectCmdShim('node_modules\\.bin\\claude.bat'),
        [innerBatPath]: npmCmdShim(innerTarget),
      });
      expect(directLaunchOfBatchShim(shimPath, dependencies)).toEqual({ program: 'node', script: scriptPath });
      expect(batchShimGiveUpOf(shimPath, dependencies)).toBeNull();
    });

    it('starts a native program directly even when an outer shim sets NODE_PATH', () => {
      const exePath = path.join(directory, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
      const dependencies = filesOf({
        [shimPath]: pnpmCmdShim('node_modules\\.bin\\claude.cmd', { nodeScript: false, nodePath: 'C:\\Users\\dev\\pnpm\\node_modules' }),
        [innerShimPath]: npmCmdShim('..\\@anthropic-ai\\claude-code\\bin\\claude.exe'),
        [exePath]: '',
      });
      expect(directLaunchOfBatchShim(shimPath, dependencies)).toEqual({ program: exePath, script: null });
      expect(batchShimGiveUpOf(shimPath, dependencies)).toBeNull();
    });

    it('passes on why an inner shim gave up', () => {
      const exePath = 'C:\\Local\\Programs\\claude\\claude.exe';
      const files = filesOf({
        [shimPath]: npmDirectCmdShim('node_modules\\.bin\\claude.cmd'),
        [innerShimPath]: '@echo off\r\n"%LOCALAPPDATA%\\Programs\\claude\\claude.exe" %*\r\n',
        [exePath]: '',
      });
      const noValue = { ...files, environment: {} };
      expect(batchShimGiveUpOf(shimPath, noValue)).toBe('unparsed');
      // The shape is the inner shim's, the one that could not be read past.
      expect(batchShimGiveUpDetailOf(shimPath, noValue)).toEqual({ gaveUp: 'unparsed', shape: 'env_var_path' });
      expect(directLaunchOfBatchShim(shimPath, { ...files, environment: { LOCALAPPDATA: 'C:\\Local' } })).toEqual({ program: exePath, script: null });
    });

    it('passes on an inner wrapper\'s target, which is gone', () => {
      const dependencies = filesOf({
        [shimPath]: npmDirectCmdShim('node_modules\\.bin\\claude.cmd'),
        [innerShimPath]: '@echo off\r\n"C:\\tools\\claude.exe" %*\r\n',
      });
      expect(batchShimGiveUpDetailOf(shimPath, dependencies)).toEqual({
        gaveUp: 'target_missing',
        shape: 'absolute_path',
        target: 'missing',
        targetKind: 'exe',
      });
    });

    it('carries an outer shim\'s variable into an inner wrapper\'s direct start', () => {
      const exeTarget = 'C:\\tools\\claude.exe';
      const dependencies = filesOf({
        [shimPath]: `@echo off\r\nset "CLAUDE_CONFIG_DIR=C:\\cfg"\r\n"%~dp0node_modules\\.bin\\claude.cmd" %*\r\n`,
        [innerShimPath]: `@echo off\r\n"${exeTarget}" %*\r\n`,
        [exeTarget]: '',
      });
      expect(directLaunchOfBatchShim(shimPath, dependencies)).toEqual({
        program: exeTarget,
        script: null,
        environment: { CLAUDE_CONFIG_DIR: 'C:\\cfg' },
      });
    });

    it('drops an inner wrapper\'s direct start when an outer shim sets a variable it cannot carry', () => {
      const exeTarget = 'C:\\tools\\claude.exe';
      const dependencies = filesOf({
        [shimPath]: `@echo off\r\nif defined CI set "CLAUDE_CONFIG_DIR=C:\\cfg"\r\n"%~dp0node_modules\\.bin\\claude.cmd" %*\r\n`,
        [innerShimPath]: `@echo off\r\n"${exeTarget}" %*\r\n`,
        [exeTarget]: '',
      });
      expect(batchShimGiveUpDetailOf(shimPath, dependencies)).toEqual({
        gaveUp: 'own_setup',
        shape: 'absolute_path',
        target: 'present',
        targetKind: 'exe',
        variable: 'conditional',
        variableName: 'other',
      });
    });

    it(`gives up on a chain longer than ${MAX_SHIM_HOPS} shims`, () => {
      const files: Record<string, string> = {};
      let current = shimPath;
      for (let hop = 1; hop <= MAX_SHIM_HOPS; hop++) {
        files[current] = npmDirectCmdShim(`next${hop}.cmd`);
        current = path.join(directory, `next${hop}.cmd`);
      }
      files[current] = npmCmdShim(innerTarget);
      expect(directLaunchOfBatchShim(shimPath, filesOf(files))).toBeNull();
      expect(batchShimGiveUpOf(shimPath, filesOf(files))).toBe('target_batch');
    });

    it('resolves a chain exactly as long as the limit', () => {
      const files: Record<string, string> = {};
      let current = shimPath;
      for (let hop = 1; hop < MAX_SHIM_HOPS; hop++) {
        files[current] = npmDirectCmdShim(`next${hop}.cmd`);
        current = path.join(directory, `next${hop}.cmd`);
      }
      files[current] = npmCmdShim('node_modules\\@anthropic-ai\\claude-code\\cli.js');
      expect(directLaunchOfBatchShim(shimPath, filesOf(files))).toEqual({ program: 'node', script: scriptPath });
    });

    it('gives up on a shim that names itself', () => {
      const dependencies = filesOf({ [shimPath]: npmDirectCmdShim('gemini.cmd') });
      expect(batchShimGiveUpOf(shimPath, dependencies)).toBe('target_batch');
    });
  });

  it('gives up as target_missing when the existence check itself throws', () => {
    const dependencies = {
      readFile: () => npmCmdShim(CMD_TARGET),
      fileExists: (): boolean => { throw new Error('EPERM'); },
    };
    expect(directLaunchOfBatchShim(shimPath, dependencies)).toBeNull();
    expect(batchShimGiveUpOf(shimPath, dependencies)).toBe('target_missing');
  });

  it('launches an npm-style shim with an .exe target directly though its text mentions NODE_PATH', () => {
    const exeTarget = 'node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe';
    const shimText = `${npmCmdShim(exeTarget)}\r\nREM SET "NODE_PATH=C:\\mock\\node_modules"\r\n`;
    expect(shimText).toContain('NODE_PATH');
    const dependencies = { readFile: () => shimText, fileExists: () => true };

    const launch = directLaunchOfBatchShim(shimPath, dependencies);
    expect(launch?.script).toBeNull();
    expect(launch?.program.endsWith('claude.exe')).toBe(true);
    expect(batchShimGiveUpOf(shimPath, dependencies)).toBeNull();
  });

  it('gives no reason for a shim it resolves', () => {
    expect(batchShimGiveUpOf(shimPath, { readFile: () => npmCmdShim(CMD_TARGET), fileExists: () => true })).toBeNull();
  });

  describe('a pnpm shim', () => {
    const NODE_PATH = 'C:\\Users\\dev\\AppData\\Local\\pnpm\\global\\5\\node_modules\\.pnpm\\node_modules';
    const exeTarget = 'global\\5\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe';
    const scriptTarget = 'global\\5\\node_modules\\@google\\gemini-cli\\bundle\\gemini.js';

    it('starts a native .exe target directly, though the shim sets NODE_PATH', () => {
      const pnpmShim = pnpmCmdShim(exeTarget, { nodeScript: false, nodePath: NODE_PATH });
      expect(pnpmShim).toContain('NODE_PATH');
      const launch = directLaunchOfBatchShim(shimPath, { readFile: () => pnpmShim, fileExists: () => true });
      expect(launch).toEqual({ program: path.join(directory, ...exeTarget.split('\\')), script: null });
    });

    it('starts a Node script with no NODE_PATH block as the shim does', () => {
      const pnpmShim = pnpmCmdShim(scriptTarget, { nodeScript: true });
      const scriptPath = path.join(directory, ...scriptTarget.split('\\'));
      const launch = directLaunchOfBatchShim(shimPath, { readFile: () => pnpmShim, fileExists: (candidate) => candidate === scriptPath });
      expect(launch).toEqual({ program: 'node', script: scriptPath });
    });

    it('refuses a Node script whose shim sets NODE_PATH, because the script may read it', () => {
      const pnpmShim = pnpmCmdShim(scriptTarget, { nodeScript: true, nodePath: NODE_PATH });
      expect(parseNpmShimTarget(pnpmShim)).not.toBeNull();
      expect(directLaunchOfBatchShim(shimPath, { readFile: () => pnpmShim, fileExists: () => true })).toBeNull();
      expect(batchShimGiveUpOf(shimPath, { readFile: () => pnpmShim, fileExists: () => true })).toBe('node_path');
    });
  });
});

// What a refused term is compared with, so a launch report can say cmd could not find the shim's own program.
describe('batchShimProgramsOf', () => {
  const directory = path.join(os.tmpdir(), 'shims');
  const outer = path.join(directory, 'claude.cmd');
  const inner = path.join(directory, 'node_modules', '.bin', 'claude.cmd');
  const programsOf = (files: Record<string, string>, onDisk: string[] = [], environment: Record<string, string> = {}): string[] => batchShimProgramsOf(outer, {
    readFile: (candidate) => {
      if (files[candidate] === undefined) throw new Error('ENOENT');
      return files[candidate];
    },
    fileExists: (candidate) => files[candidate] !== undefined || onDisk.includes(candidate),
    environment,
  });

  it('names a target that is not on disk', () => {
    expect(programsOf({ [outer]: npmDirectCmdShim('bin\\claude.exe') })).toEqual([path.join(directory, 'bin', 'claude.exe')]);
  });

  it('names every path of a chain', () => {
    expect(programsOf({
      [outer]: npmDirectCmdShim('node_modules\\.bin\\claude.cmd'),
      [inner]: npmDirectCmdShim('..\\claude-code\\claude.exe'),
    })).toEqual([inner, path.join(directory, 'node_modules', 'claude-code', 'claude.exe')]);
  });

  it('names the node a script runs through beside the script', () => {
    const script = path.join(directory, 'cli.js');
    expect(programsOf({ [outer]: npmCmdShim('cli.js') }, [script])).toEqual([script, 'node']);
  });

  it('names the target a wrapper quotes in full, and none under a variable with no value', () => {
    expect(programsOf({ [outer]: '@echo off\r\n"C:\\tools\\claude.exe" %*\r\n' })).toEqual(['C:\\tools\\claude.exe']);
    expect(programsOf({ [outer]: '@echo off\r\n"C:\\%TOOLS%\\claude.exe" %*\r\n' })).toEqual([]);
  });

  it('names the program under a variable by the path cmd prints, a variable of the shim before it included', () => {
    const underVariable = '"%TOOLS%\\claude.exe" %*\r\n';
    expect(programsOf({ [outer]: underVariable }, [], { TOOLS: 'C:\\tools' })).toEqual(['C:\\tools\\claude.exe']);
    const setsVariable = '@echo off\r\nset "TOOLS=D:\\shim"\r\n"%~dp0node_modules\\.bin\\claude.cmd" %*\r\n';
    expect(programsOf({ [outer]: setsVariable, [inner]: underVariable }, [], { TOOLS: 'C:\\tools' })).toEqual([inner, 'D:\\shim\\claude.exe']);
  });

  // A hand-written wrapper's `_prog` is its own, though npm's shims set one for themselves.
  it('names the program under a wrapper\'s own _prog', () => {
    const wrapper = '@echo off\r\nset "_prog=C:\\tools"\r\n"%_prog%\\claude.exe" %*\r\n';
    expect(programsOf({ [outer]: wrapper })).toEqual(['C:\\tools\\claude.exe']);
  });

  it('ends at a shim that names itself, and names nothing for one it cannot read', () => {
    expect(programsOf({ [outer]: npmDirectCmdShim('claude.cmd') })).toEqual([outer]);
    expect(programsOf({})).toEqual([]);
  });
});

describe('isNpmShimCandidate', () => {
  it.each(['gemini.CMD', 'gemini.cmd', 'tool.bat', 'gemini.ps1'])('accepts %s', (candidatePath) => {
    expect(isNpmShimCandidate(candidatePath)).toBe(true);
  });

  it.each(['claude.EXE', 'gemini', 'gemini.js', 'gemini.cmd.bak'])('rejects %s', (candidatePath) => {
    expect(isNpmShimCandidate(candidatePath)).toBe(false);
  });
});

describe('parseNpmShimTarget', () => {
  it('reads the script out of the 2026 npm .cmd shim, not the IF EXIST node.exe line', () => {
    expect(parseNpmShimTarget(npmCmdShim(CMD_TARGET))).toBe(CMD_TARGET);
  });

  it('reads the script out of the legacy %~dp0 .cmd shim', () => {
    expect(parseNpmShimTarget(legacyNpmCmdShim(CMD_TARGET))).toBe(CMD_TARGET);
  });

  it('reads the script out of the minimal fixture form with no separator after %~dp0', () => {
    expect(parseNpmShimTarget(minimalCmdShim('mock-gemini.js'))).toBe('mock-gemini.js');
  });

  it('reads the script out of the npm .ps1 shim, dropping the node$exe launcher references', () => {
    expect(parseNpmShimTarget(npmPs1Shim(PS1_TARGET))).toBe(PS1_TARGET);
  });

  it('reads the script out of a real extensionless sh shim, dropping the $basedir/node launcher', () => {
    expect(parseNpmShimTarget(npmShShim('../vitest/vitest.mjs'))).toBe('../vitest/vitest.mjs');
  });

  it('reads a $basedir_win reference', () => {
    expect(parseNpmShimTarget('exec "$PROG_EXE"  "$basedir_win/receiver.js" "$@"\n')).toBe('receiver.js');
  });

  it('returns null for empty content', () => {
    expect(parseNpmShimTarget('')).toBeNull();
  });

  it('returns null for a Scoop-style shim that quotes an absolute path', () => {
    const scoopShim = ['@rem shim', '@"C:\\Users\\dev\\scoop\\apps\\tool\\current\\tool.exe" %*', ''].join('\r\n');
    expect(parseNpmShimTarget(scoopShim)).toBeNull();
  });

  it('returns null for a batch file that only references node.exe next to itself', () => {
    const nodeOnly = ['@IF EXIST "%~dp0\\node.exe" (', '  "%~dp0\\node.exe" %*', ')', ''].join('\r\n');
    expect(parseNpmShimTarget(nodeOnly)).toBeNull();
  });
});

describe('npmShimTargetPath', () => {
  const shimDirectory = path.join(os.tmpdir(), 'kangentic-shim-dir');
  const shimPath = path.join(shimDirectory, 'gemini.cmd');
  const expectedTarget = path.join(shimDirectory, 'node_modules', '@google', 'gemini-cli', 'bundle', 'gemini.js');

  it('resolves a backslash target against the shim directory', () => {
    const resolved = npmShimTargetPath(shimPath, { readFile: () => npmCmdShim(CMD_TARGET) });
    expect(resolved).toBe(expectedTarget);
  });

  it('resolves a forward-slash target against the shim directory', () => {
    const resolved = npmShimTargetPath(shimPath, { readFile: () => npmPs1Shim(PS1_TARGET) });
    expect(resolved).toBe(expectedTarget);
  });

  it('returns null when the shim cannot be read', () => {
    const resolved = npmShimTargetPath(shimPath, {
      readFile: () => {
        throw Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });
      },
    });
    expect(resolved).toBeNull();
  });

  it('returns null when the content is not an npm shim', () => {
    expect(npmShimTargetPath(shimPath, { readFile: () => '@echo off\r\necho 1.2.3\r\n' })).toBeNull();
  });
});

describe('missingNpmShimTarget', () => {
  const shimDirectory = path.join(os.tmpdir(), 'kangentic-shim-dir');
  const shimPath = path.join(shimDirectory, 'gemini.cmd');
  const expectedTarget = path.join(shimDirectory, 'node_modules', '@google', 'gemini-cli', 'bundle', 'gemini.js');

  it('returns the absolute target when the shim parses and the target is absent', () => {
    const missing = missingNpmShimTarget(shimPath, {
      readFile: () => npmCmdShim(CMD_TARGET),
      fileExists: () => false,
    });
    expect(missing).toBe(expectedTarget);
  });

  it('returns null when the target exists', () => {
    const checkedPaths: string[] = [];
    const missing = missingNpmShimTarget(shimPath, {
      readFile: () => npmCmdShim(CMD_TARGET),
      fileExists: (candidatePath) => {
        checkedPaths.push(candidatePath);
        return true;
      },
    });
    expect(missing).toBeNull();
    expect(checkedPaths).toEqual([expectedTarget]);
  });

  it('returns null when the shim cannot be read, so the caller falls back to a normal probe', () => {
    const missing = missingNpmShimTarget(shimPath, {
      readFile: () => {
        throw new Error('EACCES');
      },
      fileExists: () => false,
    });
    expect(missing).toBeNull();
  });

  it('returns null for a non-shim, without consulting fileExists', () => {
    const fileExists = () => {
      throw new Error('fileExists must not be called for a non-shim');
    };
    expect(missingNpmShimTarget(shimPath, { readFile: () => 'echo 1.2.3', fileExists })).toBeNull();
  });

  it('treats a throwing fileExists as unknown rather than failing detection', () => {
    const missing = missingNpmShimTarget(shimPath, {
      readFile: () => npmCmdShim(CMD_TARGET),
      fileExists: () => {
        throw new TypeError('existsSync is not a function');
      },
    });
    expect(missing).toBeNull();
  });
});
