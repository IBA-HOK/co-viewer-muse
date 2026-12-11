// Numeric character references (&#...;) are decoded with code points so
// non-BMP characters (e.g. emoji) are preserved instead of being truncated to
// their lower 16 bits. Invalid references are left untouched.
export function decodeNumericEntities(s: string): string {
  return s.replace(/&#(?:[xX]([0-9a-fA-F]+)|(\d+));/g, (match, hex: string | undefined, dec: string | undefined) => {
    const codePoint = hex !== undefined ? parseInt(hex, 16) : Number(dec);
    if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return match;
    // Surrogate code points are not valid Unicode scalar values.
    if (codePoint >= 0xd800 && codePoint <= 0xdfff) return match;
    return String.fromCodePoint(codePoint);
  });
}

export function decodeHtmlEntities(s: string): string {
  return decodeNumericEntities(s)
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

export function decodeXmlEntities(s: string): string {
  return decodeHtmlEntities(s);
}
