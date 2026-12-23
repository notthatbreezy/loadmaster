/**
 * Increment the patch component of a semantic version string (e.g. "1.3.0" -> "1.3.1").
 * Browser-safe helper shared between definition parsing and the canvas UI.
 */
export function bumpPatchVersion(version: string): string {
  const trimmed = version.trim();
  const semverMatch = /^(\d+)\.(\d+)\.(\d+)(.*)$/.exec(trimmed);
  if (semverMatch) {
    const major = semverMatch[1]!;
    const minor = semverMatch[2]!;
    const patch = Number.parseInt(semverMatch[3]!, 10) + 1;
    const suffix = semverMatch[4] ?? "";
    return `${major}.${minor}.${patch}${suffix}`;
  }
  const twoPartMatch = /^(\d+)\.(\d+)$/.exec(trimmed);
  if (twoPartMatch) {
    return `${twoPartMatch[1]}.${twoPartMatch[2]}.1`;
  }
  return trimmed.length > 0 ? `${trimmed}.1` : "1.0.1";
}
