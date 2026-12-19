const OPEN = '<omniscient_map_check>';
const CLOSE = '</omniscient_map_check>';

/**
 * Appends a hidden map-freshness note after the user's text so conversation titles and template
 * pre-prompts stay unaffected.
 */
export function withMapNote(text: string, note: string): string {
  return `${text}\n\n${OPEN}\n${note}\n${CLOSE}`;
}

/**
 * Removes a trailing `<omniscient_map_check>` block (allowing trailing whitespace) from a message.
 * Returns the text unchanged when it does not end with one.
 */
export function withoutMapNote(text: string): string {
  const trimmedEnd = text.trimEnd();
  if (!trimmedEnd.endsWith(`\n${CLOSE}`)) return text;
  const closeStart = trimmedEnd.length - CLOSE.length - 1;
  const openMarker = `${OPEN}\n`;
  const openStart = trimmedEnd.lastIndexOf(openMarker, closeStart);
  if (openStart < 0) return text;
  if (openStart >= 2 && trimmedEnd.slice(openStart - 2, openStart) === '\n\n') {
    return trimmedEnd.slice(0, openStart - 2);
  }
  if (openStart === 0) return '';
  return text;
}
