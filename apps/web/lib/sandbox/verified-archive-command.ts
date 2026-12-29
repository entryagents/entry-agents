function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function buildVerifiedArchiveCommand(
  cwd: string,
  tmp: string,
  put: string,
  get: string,
  maxBytes: number,
  previousSha?: string,
  writeId?: string,
): string {
  // No exclusions or individual-file limits: oversized/incomplete archives fail closed.
  return [
    "set -euo pipefail",
    "trap " + shellQuote("rm -f " + shellQuote(tmp)) + " EXIT",
    "test -d " + shellQuote(cwd),
    "tar --sort=name -czf " + shellQuote(tmp) + " -C " + shellQuote(cwd) + " .",
    "tar -tzf " + shellQuote(tmp) + " >/dev/null",
    "SIZE=$(wc -c < " + shellQuote(tmp) + ")",
    'if [ "$SIZE" -le 0 ] || [ "$SIZE" -gt ' +
      maxBytes +
      " ]; then echo ENTRY_BACKUP_SIZE_LIMIT >&2; exit 1; fi",
    "SHA=$(sha256sum " + shellQuote(tmp) + " | cut -d' ' -f1)",
    ...(/^[a-f0-9]{64}$/.test(previousSha ?? "")
      ? [
          'if [ "$SHA" = ' +
            shellQuote(previousSha!) +
            ' ]; then printf "unchanged %s %s" "$SIZE" "$SHA"; exit 0; fi',
        ]
      : []),
    // Prepared receipt is a diagnostic hint, not an authenticated provider outcome.
    'printf "ENTRY_BACKUP_PREPARED %s %s\\n" "$SIZE" "$SHA" >&2',
    "curl -fsS -X PUT --upload-file " +
      shellQuote(tmp) +
      " -H 'Content-Type: application/gzip' -H 'If-None-Match: *' " +
      (writeId
        ? "-H " + shellQuote("x-amz-meta-write-id: " + writeId) + " "
        : "") +
      shellQuote(put),
    "REMOTE_SHA=$(curl -fsS " +
      shellQuote(get) +
      " | sha256sum | cut -d' ' -f1)",
    'test "$SHA" = "$REMOTE_SHA"',
    'printf "%s %s" "$SIZE" "$SHA"',
  ].join("\n");
}
