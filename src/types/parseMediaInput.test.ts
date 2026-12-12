import { describe, it, expect } from 'vitest';
import { parseMediaInput } from './index';

describe('parseMediaInput raw Niconico IDs', () => {
  it('treats 11-character sm/nm/so IDs as Niconico', () => {
    expect(parseMediaInput('sm123456789')).toEqual({
      platform: 'niconico',
      videoId: 'sm123456789',
    });
    expect(parseMediaInput('nm123456789')).toEqual({
      platform: 'niconico',
      videoId: 'nm123456789',
    });
    expect(parseMediaInput('so123456789')).toEqual({
      platform: 'niconico',
      videoId: 'so123456789',
    });
  });

  it('keeps shorter Niconico raw IDs as Niconico', () => {
    expect(parseMediaInput('sm9')).toEqual({ platform: 'niconico', videoId: 'sm9' });
    expect(parseMediaInput('sm12345678')).toEqual({
      platform: 'niconico',
      videoId: 'sm12345678',
    });
  });

  it('keeps a raw 11-character YouTube ID as YouTube', () => {
    expect(parseMediaInput('dQw4w9WgXcQ')).toEqual({
      platform: 'youtube',
      videoId: 'dQw4w9WgXcQ',
    });
  });
});

describe('parseMediaInput URLs', () => {
  it('parses explicit Niconico URLs as Niconico', () => {
    expect(parseMediaInput('https://www.nicovideo.jp/watch/sm123456789')).toEqual({
      platform: 'niconico',
      videoId: 'sm123456789',
    });
  });

  it('parses explicit YouTube URLs as YouTube', () => {
    expect(parseMediaInput('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toEqual({
      platform: 'youtube',
      videoId: 'dQw4w9WgXcQ',
    });
  });

  it('trims surrounding whitespace before parsing', () => {
    expect(parseMediaInput('  sm123456789  ')).toEqual({
      platform: 'niconico',
      videoId: 'sm123456789',
    });
  });
});

describe('parseMediaInput Niconico ID boundaries', () => {
  it('rejects Niconico URLs whose ID is followed by an ID character', () => {
    expect(parseMediaInput('https://www.nicovideo.jp/watch/sm9extra')).toBeNull();
    expect(parseMediaInput('https://nico.ms/sm9extra')).toBeNull();
    expect(
      parseMediaInput('https://embed.nicovideo.jp/watch/nm123extra')
    ).toBeNull();
  });

  it('still parses valid Niconico URLs with ID followed by a URL delimiter', () => {
    expect(
      parseMediaInput('https://www.nicovideo.jp/watch/sm123456789?from=0')
    ).toEqual({ platform: 'niconico', videoId: 'sm123456789' });
    expect(parseMediaInput('https://nico.ms/sm9')).toEqual({
      platform: 'niconico',
      videoId: 'sm9',
    });
    expect(
      parseMediaInput('https://embed.nicovideo.jp/watch/nm123#t=10')
    ).toEqual({ platform: 'niconico', videoId: 'nm123' });
    expect(
      parseMediaInput('https://www.nicovideo.jp/watch/sm123456789&t=10')
    ).toEqual({ platform: 'niconico', videoId: 'sm123456789' });
    expect(
      parseMediaInput('https://www.nicovideo.jp/watch/sm123456789/')
    ).toEqual({ platform: 'niconico', videoId: 'sm123456789' });
  });
});

describe('parseMediaInput YouTube ID boundaries', () => {
  it('rejects YouTube URLs whose ID is longer than 11 characters', () => {
    expect(
      parseMediaInput('https://www.youtube.com/watch?v=dQw4w9WgXcQextra')
    ).toBeNull();
    expect(parseMediaInput('https://youtu.be/dQw4w9WgXcQextra')).toBeNull();
    expect(
      parseMediaInput('https://www.youtube.com/embed/dQw4w9WgXcQextra')
    ).toBeNull();
    expect(
      parseMediaInput('https://www.youtube.com/shorts/dQw4w9WgXcQextra')
    ).toBeNull();
    expect(
      parseMediaInput('https://www.youtube.com/v/dQw4w9WgXcQextra')
    ).toBeNull();
  });

  it('still parses valid YouTube URLs with ID followed by a URL delimiter', () => {
    expect(
      parseMediaInput('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=10')
    ).toEqual({ platform: 'youtube', videoId: 'dQw4w9WgXcQ' });
    expect(
      parseMediaInput('https://youtu.be/dQw4w9WgXcQ?t=2')
    ).toEqual({ platform: 'youtube', videoId: 'dQw4w9WgXcQ' });
    expect(
      parseMediaInput('https://www.youtube.com/embed/dQw4w9WgXcQ?start=5')
    ).toEqual({ platform: 'youtube', videoId: 'dQw4w9WgXcQ' });
  });
});
