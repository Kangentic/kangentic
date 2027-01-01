/**
 * The C library this Linux system runs, for telling a system that is too old
 * from any other failure. The minimum is src/shared/release/linux-minimum.json.
 */
import { compareVersions } from '../../shared/release/version-compare';

/** Node 24 has the property and its published types do not. */
type ReportWithNetworkSwitch = NodeJS.ProcessReport & { excludeNetwork: boolean };

/** Such as `2.31`. Null on Windows, macOS and musl, and where it cannot be read. */
export function systemGlibcVersion(): string | null {
  const report = process.report as ReportWithNetworkSwitch | undefined;
  if (!report) return null;
  const excludedNetwork = report.excludeNetwork;
  try {
    // The network part of a report looks up host names, which can block.
    report.excludeNetwork = true;
    const { header } = report.getReport() as { header?: { glibcVersionRuntime?: unknown } };
    const version = header?.glibcVersionRuntime;
    return typeof version === 'string' && /^\d+\.\d+/.test(version) ? version : null;
  } catch {
    // report-ok: an unreadable version reads as unknown, which refuses nothing
    return null;
  } finally {
    report.excludeNetwork = excludedNetwork;
  }
}

/** Whether `version` is known and below `minimum`. An unknown one is not refused, so a system that would work is never locked out. */
export function isGlibcTooOld(version: string | null, minimum: string): boolean {
  return version !== null && compareVersions(version, minimum) < 0;
}
