// Novel inline-formatting preservation. Paragraphs are sent to the model with
// unambiguous markers around styled inline runs (italic thoughts, bold words,
// links, styled spans, explicit <br>), and the translated text is rebuilt into
// the same inline elements afterwards.

const ALWAYS_MARK = new Set([
  'EM', 'I', 'STRONG', 'B', 'U', 'S', 'MARK', 'SUB', 'SUP',
  'FONT', 'SMALL', 'BIG', 'Q', 'CITE', 'ABBR', 'A', 'CODE'
]);
const TEXT_STYLE_ATTRS = new Set(['style', 'class']);
const MARKER_RE = /⟦(?:\/(\d+)|(\d+)|(br))⟧/g;
const ANY_MARKER_RE = /⟦(?:\/?\d+|br)⟧/g;

function markerAttributes(node) {
  return [...(node.attributes || [])]
    .filter(attr => attr && attr.name && attr.name.toLowerCase() !== 'id')
    .map(attr => [attr.name, String(attr.value ?? '')]);
}

function walkMarked(node, out, blueprint, counter) {
  // Text nodes: collapse raw HTML whitespace/newlines into single spaces.
  if (node.nodeType === 3 || typeof node.nodeValue === 'string') {
    out.push(String(node.nodeValue ?? '').replace(/\s+/g, ' '));
    return;
  }
  if (node.nodeType !== 1 && !node.tagName) return;
  const tag = String(node.tagName || '').toUpperCase();
  if (tag === 'BR') { out.push('⟦br⟧'); return; }
  if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE') return;
  const attrs = markerAttributes(node);
  const styledSpan = tag === 'SPAN' && attrs.some(([name, value]) => TEXT_STYLE_ATTRS.has(name.toLowerCase()) && value.trim());
  const meaningful = ALWAYS_MARK.has(tag) || styledSpan;
  const children = node.childNodes || [];
  if (meaningful && String(node.textContent || '').trim()) {
    const id = String(++counter.value);
    blueprint[id] = { tag: tag.toLowerCase(), attrs };
    out.push('⟦' + id + '⟧');
    for (const child of children) walkMarked(child, out, blueprint, counter);
    out.push('⟦/' + id + '⟧');
    return;
  }
  for (const child of children) walkMarked(child, out, blueprint, counter);
}

/**
 * Serializes a paragraph DOM node into marked plain text plus a blueprint of
 * inline elements. Returns { text, blueprint, hasMarkup }.
 */
export function serializeMarkedParagraph(root) {
  const blueprint = {};
  const out = [];
  const counter = { value: 0 };
  for (const child of (root && root.childNodes) || []) walkMarked(child, out, blueprint, counter);
  let text = out.join('')
    .replace(/[\t\r\n]+/g, ' ')
    .replace(/ {2,}/g, ' ')
    .trim();
  // Literal marker-like characters in story text would confuse parsing.
  const literalMarkers = text.replace(ANY_MARKER_RE, '');
  if (literalMarkers.includes('⟦') || literalMarkers.includes('⟧')) {
    text = text.replace(/[⟦⟧]/g, '');
  }
  return { text, blueprint, hasMarkup: Object.keys(blueprint).length > 0 };
}

/** Splits translated marked text into open/close/br/text tokens. */
export function tokenizeMarkedText(marked) {
  const source = String(marked || '');
  const tokens = [];
  MARKER_RE.lastIndex = 0;
  let last = 0, match;
  while ((match = MARKER_RE.exec(source))) {
    if (match.index > last) tokens.push({ type: 'text', text: source.slice(last, match.index) });
    if (match[3]) tokens.push({ type: 'br' });
    else if (match[1]) tokens.push({ type: 'close', id: match[1] });
    else tokens.push({ type: 'open', id: match[2] });
    last = MARKER_RE.lastIndex;
  }
  if (last < source.length) tokens.push({ type: 'text', text: source.slice(last) });
  // Drop malformed marker leftovers so they can never reach the screen.
  return tokens.map(token => token.type === 'text'
    ? { ...token, text: token.text.replace(/⟦[^⟧]{0,12}⟧/g, '').replace(/[⟦⟧]/g, '') }
    : token).filter(token => token.type !== 'text' || token.text);
}

/** Plain translation without formatting markers (fallback and text checks). */
export function stripMarkers(text) {
  return String(text || '').replace(ANY_MARKER_RE, '').replace(/[⟦⟧]/g, '').trim();
}

/** Whether a token stream actually contains formatting markers. */
export function hasFormattingTokens(tokens) {
  return tokens.some(token => token.type === 'open' || token.type === 'close' || token.type === 'br');
}
