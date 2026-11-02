/** Single-quoted bash word: nothing inside is expanded. */
export function singleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
