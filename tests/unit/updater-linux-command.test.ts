/**
 * The command the Updates page offers a Linux host with no graphical password
 * prompt (task #1264, decision 6A). A wrong manager or an unquoted path hands
 * the user a command that fails in their terminal.
 */
import { describe, expect, it } from 'vitest';
import { linuxInstallCommand, quoteShellPath } from '../../src/main/updater-linux-command';

const has = (...names: string[]) => (name: string) => names.includes(name);

describe('linuxInstallCommand', () => {
  it('installs a .deb with apt, or dpkg when apt is missing', () => {
    expect(linuxInstallCommand('/home/dev/.cache/kangentic-updater/pending/kangentic_0.66.0_amd64.deb', has('apt', 'dpkg')))
      .toBe('sudo apt install /home/dev/.cache/kangentic-updater/pending/kangentic_0.66.0_amd64.deb');
    expect(linuxInstallCommand('/tmp/kangentic_0.66.0_amd64.deb', has('dpkg'))).toBe('sudo dpkg -i /tmp/kangentic_0.66.0_amd64.deb');
  });

  it('installs an .rpm with dnf, then zypper, then yum', () => {
    expect(linuxInstallCommand('/tmp/kangentic-0.66.0-1.x86_64.rpm', has('dnf', 'yum'))).toBe('sudo dnf install /tmp/kangentic-0.66.0-1.x86_64.rpm');
    expect(linuxInstallCommand('/tmp/kangentic-0.66.0-1.x86_64.rpm', has('zypper'))).toBe('sudo zypper install /tmp/kangentic-0.66.0-1.x86_64.rpm');
    expect(linuxInstallCommand('/tmp/kangentic-0.66.0-1.x86_64.rpm', has('yum'))).toBe('sudo yum install /tmp/kangentic-0.66.0-1.x86_64.rpm');
  });

  it('offers no command when no manager for the package exists, or the file is neither', () => {
    expect(linuxInstallCommand('/tmp/kangentic_0.66.0_amd64.deb', has('dnf'))).toBeNull();
    expect(linuxInstallCommand('/tmp/kangentic.AppImage', has('apt', 'dnf'))).toBeNull();
  });
});

describe('quoteShellPath', () => {
  it('leaves a plain path bare and single-quotes one with spaces or quotes', () => {
    expect(quoteShellPath('/tmp/a_b-1.2.deb')).toBe('/tmp/a_b-1.2.deb');
    expect(quoteShellPath("/home/dev/My Cache/it's.deb")).toBe(`'/home/dev/My Cache/it'\\''s.deb'`);
  });

  it('single-quotes a path with a tilde, which the shell would expand', () => {
    expect(quoteShellPath('~/Downloads/kangentic.deb')).toBe(`'~/Downloads/kangentic.deb'`);
    expect(quoteShellPath('/home/dev/a~b.deb')).toBe(`'/home/dev/a~b.deb'`);
  });
});
