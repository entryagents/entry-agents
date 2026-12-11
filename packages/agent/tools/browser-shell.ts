/** Single-quotes a value for safe use in a POSIX shell command. */
export function shellEscape(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
