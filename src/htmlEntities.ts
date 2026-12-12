// Numeric character references (&#...;) are decoded with code points so
// non-BMP characters (e.g. emoji) are preserved instead of being truncated to
// their lower 16 bits. Invalid references are left untouched.
const NUMERIC_ENTITY_PATTERN = /&#(?:[xX]([0-9a-fA-F]+)|(\d+));/g;

function decodeNumericReference(match: string, hex: string | undefined, dec: string | undefined): string {
  const codePoint = hex !== undefined ? parseInt(hex, 16) : Number(dec);
  if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return match;
  // Surrogate code points are not valid Unicode scalar values.
  if (codePoint >= 0xd800 && codePoint <= 0xdfff) return match;
  return String.fromCodePoint(codePoint);
}

export function decodeNumericEntities(s: string): string {
  return s.replace(NUMERIC_ENTITY_PATTERN, (match, hex: string | undefined, dec: string | undefined) =>
    decodeNumericReference(match, hex, dec),
  );
}

const NAMED_ENTITIES: Record<string, string> = {
  quot: '"',
  apos: "'",
  lt: '<',
  gt: '>',
  amp: '&',
};

// Numeric and named references are resolved in a single pass so that an `&`
// produced by one reference is never reinterpreted by a later replacement.
const HTML_ENTITY_PATTERN = /&#(?:[xX]([0-9a-fA-F]+)|(\d+));|&(quot|apos|lt|gt|amp);/g;

export function decodeHtmlEntities(s: string): string {
  return s.replace(
    HTML_ENTITY_PATTERN,
    (match, hex: string | undefined, dec: string | undefined, name: string | undefined) => {
      if (name !== undefined) return NAMED_ENTITIES[name];
      return decodeNumericReference(match, hex, dec);
    },
  );
}

export function decodeXmlEntities(s: string): string {
  return decodeHtmlEntities(s);
}
