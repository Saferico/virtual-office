// Turn the web addresses in a chat message into parts the browser can render
// as links, without ever building HTML from message text.

const URL_PATTERN = /\bhttps?:\/\/[^\s<>"'`]+/gi;
// Punctuation that usually ends a sentence rather than the address.
const TRAILING = /[.,;:!?)\]}]+$/;

export function linkParts(text) {
  const parts = [];
  const source = String(text ?? '');
  let last = 0;
  for (const match of source.matchAll(URL_PATTERN)) {
    let url = match[0];
    const trailing = url.match(TRAILING)?.[0] ?? '';
    if (trailing) url = url.slice(0, -trailing.length);
    let safe = null;
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') safe = parsed.href;
    } catch {
      safe = null;
    }
    if (!safe) continue;
    if (match.index > last) parts.push({ text: source.slice(last, match.index) });
    parts.push({ text: url, href: safe });
    last = match.index + url.length;
  }
  if (last < source.length) parts.push({ text: source.slice(last) });
  return parts;
}
