import { describe, expect, it } from 'vitest';
import { decodeHtmlEntities, decodeNumericEntities, decodeXmlEntities } from './htmlEntities';

function containsLoneSurrogate(value: string): boolean {
  for (const char of value) {
    const codePoint = char.codePointAt(0)!;
    if (codePoint >= 0xd800 && codePoint <= 0xdfff) return true;
  }
  return false;
}

describe('decodeHtmlEntities', () => {
  it('decodes decimal and hexadecimal numeric references', () => {
    expect(decodeHtmlEntities('A & B &#39; C &#x27; D')).toBe("A & B ' C ' D");
  });

  it('decodes non-BMP numeric references', () => {
    expect(decodeHtmlEntities('&#128512; &#x1F600;')).toBe('😀 😀');
  });

  it('keeps the existing named and BMP numeric results', () => {
    expect(decodeHtmlEntities('&quot;&apos;&lt;&gt;&amp;&#12354;')).toBe('"\'<>&あ');
  });

  it('does not double-decode an escaped numeric reference', () => {
    expect(decodeHtmlEntities('&amp;#x27;')).toBe('&#x27;');
  });

  it('does not re-decode the result of a numeric reference', () => {
    expect(decodeHtmlEntities('&#38;quot;')).toBe('&quot;');
    expect(decodeHtmlEntities('&#38;lt;')).toBe('&lt;');
    expect(decodeHtmlEntities('&#38;amp;')).toBe('&amp;');
  });

  it('does not double-decode an escaped named reference', () => {
    expect(decodeHtmlEntities('&amp;quot;')).toBe('&quot;');
  });

  it('leaves out-of-range and surrogate references unchanged without throwing', () => {
    expect(decodeHtmlEntities('&#x110000;')).toBe('&#x110000;');
    expect(decodeHtmlEntities('&#55296;')).toBe('&#55296;');
  });
});

describe('decodeNumericEntities', () => {
  it('accepts uppercase hexadecimal prefixes', () => {
    expect(decodeNumericEntities('&#X1F600;')).toBe('😀');
  });
});

describe('decodeXmlEntities', () => {
  it('decodes decimal and hexadecimal non-BMP references without lone surrogates', () => {
    const result = decodeXmlEntities('&#128512; と &#x1F600;');
    expect(result).toBe('😀 と 😀');
    expect(containsLoneSurrogate(result)).toBe(false);
  });

  it('keeps the existing named and decimal BMP results', () => {
    expect(decodeXmlEntities('&quot;&apos;&lt;&gt;&amp;&#12354;')).toBe('"\'<>&あ');
  });

  it('leaves invalid references unchanged without throwing', () => {
    expect(decodeXmlEntities('&#x110000;')).toBe('&#x110000;');
    expect(decodeXmlEntities('&#55296;')).toBe('&#55296;');
  });
});
