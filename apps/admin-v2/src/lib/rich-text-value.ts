/**
 * Rich text with nothing in it is one value everywhere. The editor writes
 * `<p></p>` for an emptied field and `<p></p><p></p>` after an Enter; a new
 * resource has `null` or `""`. All of them mean "no text": a form never
 * validates, saves or compares them as different values.
 *
 * Content past this length always has text in it (it would take hundreds of
 * empty paragraphs), so the keystroke path never parses it.
 */
const SURELY_HAS_TEXT = 2000;
const EMPTY_ENTITIES = /&(?:nbsp|tab|newline|#0*(?:9|10|12|13|32|160)|#x0*(?:9|a|c|d|20|a0));/gi;
const RAW_TEXT_CONTENT = /<(script|style|noembed|noframes|noscript|plaintext|template|textarea|title|xmp)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
const RENDERABLE_EMPTY_NODE = /<(?:hr|img|iframe)\b/i;

export function isEmptyRichText(html: string | null | undefined): boolean {
  if (!html) return true;
  if (html.length > SURELY_HAS_TEXT) return false;
  const withoutRawText = html.replace(RAW_TEXT_CONTENT, "").replace(/<!--[\s\S]*?-->/g, "");
  if (RENDERABLE_EMPTY_NODE.test(withoutRawText)) return false;
  const text = withoutRawText
    .replace(/<[^>]*>/g, "")
    .replace(EMPTY_ENTITIES, " ")
    .replace(/[\s\u00a0]/g, "");
  return text.length === 0;
}

/** The editor's value: `""` for an empty field, the HTML as written otherwise. */
export function richTextOrEmpty(html: string | null | undefined): string {
  return isEmptyRichText(html) ? "" : (html as string);
}

/** A nullable form field's value: `null` for an empty field, the HTML as written otherwise. */
export function richTextOrNull(html: string | null | undefined): string | null {
  return isEmptyRichText(html) ? null : (html as string);
}
