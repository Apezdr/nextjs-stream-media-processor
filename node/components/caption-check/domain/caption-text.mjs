/**
 * Reading a caption file: its cues, and its text as words that can be compared
 * with words heard in the film.
 */

const CUE_TIMES = /(\d+):(\d{1,2}):(\d{1,2})[,.](\d{1,3})\s*-->\s*(\d+):(\d{1,2}):(\d{1,2})[,.](\d{1,3})[^\n]*\n?/g;

const seconds = (h, m, s, ms) => Number(h) * 3600 + Number(m) * 60 + Number(s) + Number(ms.padEnd(3, '0')) / 1000;

/** A caption file's bytes as text: UTF-8 or UTF-16 where they are that, else Windows-1252. */
export function decodeCaption(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

/**
 * The cues of an SRT, in order of time.
 *
 * @param {string} srt
 * @returns {Array<{ start: number, end: number, text: string }>} Times in seconds
 */
export function parseCues(srt) {
  const text = srt.replace(/\r\n?/g, '\n');
  const matches = [...text.matchAll(CUE_TIMES)];
  return matches
    .map((match, position) => {
      const next = matches[position + 1]?.index ?? text.length;
      const [, h1, m1, s1, ms1, h2, m2, s2, ms2] = match;
      return {
        start: seconds(h1, m1, s1, ms1),
        end: seconds(h2, m2, s2, ms2),
        // Up to the next cue's times lies this cue's text, then the next one's number.
        text: text.slice(match.index + match[0].length, next).replace(/\n\s*\d+\s*$/, '').trim(),
      };
    })
    .sort((a, b) => a.start - b.start);
}

/**
 * The spoken words of a piece of text, written the same way whoever wrote
 * them: lower case, no accents, no punctuation. What nobody says is left out:
 * markup, sounds in brackets, the speaker's name before a line.
 */
export function spokenWords(text) {
  return (
    text
      .replace(/<[^>]*>|\{[^}]*\}|\[[^\]]*\]|\([^)]*\)/g, ' ')
      .replace(/^[-\s]*\p{Lu}[\p{Lu}\p{N} .'-]+:/gmu, ' ')
      .normalize('NFD')
      .replace(/\p{M}|['’‘`´]/gu, '')
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []
  );
}
