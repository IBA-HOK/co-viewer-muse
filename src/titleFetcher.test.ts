import { describe, expect, it } from 'vitest';
import { extractNicoWatchTitle } from './titleFetcher';

describe('extractNicoWatchTitle', () => {
  it('keeps quoted text inside an og:title content attribute intact', () => {
    const html = '<meta property="og:title" content="A &quot;B&quot; C">';
    expect(extractNicoWatchTitle(html)).toBe('A "B" C');
  });

  it('falls back to the title element and strips the niconico suffix', () => {
    const html = '<title>A &amp; B - ニコニコ動画</title>';
    expect(extractNicoWatchTitle(html)).toBe('A & B');
  });

  it('decodes &#39; and &apos; in titles', () => {
    expect(
      extractNicoWatchTitle('<meta property="og:title" content="It&#39;s &apos;quoted&apos;">')
    ).toBe("It's 'quoted'");
  });

  it('prefers og:title over the title element', () => {
    const html = [
      '<meta property="og:title" content="OG title">',
      '<title>Fallback title - ニコニコ動画</title>',
    ].join('');
    expect(extractNicoWatchTitle(html)).toBe('OG title');
  });

  it('returns null when neither og:title nor title exists', () => {
    expect(extractNicoWatchTitle('<html><body>no title</body></html>')).toBeNull();
  });
});
