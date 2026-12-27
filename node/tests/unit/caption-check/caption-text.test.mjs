import { describe, it, expect } from '@jest/globals';
import { decodeCaption, parseCues, spokenWords } from '../../../components/caption-check/domain/caption-text.mjs';

describe('decodeCaption', () => {
  it.each([
    ['UTF-8', Buffer.from('¿Qué?', 'utf8')],
    ['UTF-16 with its mark', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('¿Qué?', 'utf16le')])],
    ['Windows-1252', Buffer.from('¿Qué?', 'latin1')],
  ])('reads %s', (_name, bytes) => {
    expect(decodeCaption(bytes)).toBe('¿Qué?');
  });
});

describe('parseCues', () => {
  it('reads times and text, in order of time, whatever the line ends', () => {
    const srt = '2\r\n00:01:02,500 --> 00:01:04,000\r\nSecond\r\nline\r\n\r\n1\r\n0:00:01.5 --> 0:00:02.25 X1:0\r\nFirst\r\n';
    expect(parseCues(srt)).toEqual([
      { start: 1.5, end: 2.25, text: 'First' },
      { start: 62.5, end: 64, text: 'Second\nline' },
    ]);
  });

  it('finds none in a file that has none', () => {
    expect(parseCues('')).toEqual([]);
    expect(parseCues('<html>Not found</html>')).toEqual([]);
  });
});

describe('spokenWords', () => {
  it('leaves out what nobody says', () => {
    expect(spokenWords('<i>JOHN: Hello,</i>\n[door slams] - It\'s (sighs) me!')).toEqual(['hello', 'its', 'me']);
  });

  it('writes a word the same way whoever wrote it', () => {
    expect(spokenWords('Déjà vu, don’t')).toEqual(spokenWords("deja VU don't"));
  });
});
