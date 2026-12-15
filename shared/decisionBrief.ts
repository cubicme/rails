// Reporting lines belong to the runner. Keep the original artifact available in the raw view.
export const REPORT_LINE = /^[\s>#*_`~-]*(OUTCOME|VARS|ASK|CALL|ANSWER)\s*[*_`~]*\s*:(.*)$/;

export function decisionBrief(message: string): string {
  const lines = message.trimEnd().split(/\r?\n/);
  let footer = lines.length;
  let fence = '';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    const marker = /^(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker && !fence) {
      fence = marker;
    } else if (fence && line.startsWith(fence) && line.replaceAll(fence[0], '') === '') {
      fence = '';
    } else if (!fence && REPORT_LINE.test(line)) {
      // Pretty-printed VARS may continue after the keyword. Consume only a complete JSON object.
      const match = line.match(REPORT_LINE)!;
      const start = i;
      if (match[1] === 'VARS' && match[2].trim() === '{') {
        while (i + 1 < lines.length && !/^\s*}\s*$/.test(lines[i])) i++;
        try { JSON.parse(['{', ...lines.slice(start + 1, i + 1)].join('\n')); }
        catch { footer = lines.length; continue; }
      }
      footer = Math.min(start, footer);
      continue;
    }
    if (line) footer = lines.length;
  }
  return lines.slice(0, footer).join('\n').trim();
}
