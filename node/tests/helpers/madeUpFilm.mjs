/**
 * A film nobody made, to check captions against: cues at irregular times with
 * made-up lines, and what is heard in a stretch of it. Seeded, so it is the same
 * film in every run.
 */

function randomFrom(seed) {
  let state = seed;
  return () => {
    state = (state * 1664525 + 1013904223) % 4294967296;
    return state / 4294967296;
  };
}

const SYLLABLES = ['ka', 'lo', 'mi', 'ter', 'san', 'vo', 'ri', 'den', 'pu', 'gal', 'ne', 'sho'];

/**
 * @param {number} seed - Another seed is another film
 * @param {number} duration - In seconds
 * @returns {Array<{ start: number, end: number, text: string }>} Its caption
 */
export function madeUpCaption(seed, duration) {
  const random = randomFrom(seed);
  const pick = (list) => list[Math.floor(random() * list.length)];
  const cues = [];
  for (let start = 5 + random() * 10; start < duration - 10; ) {
    const words = Array.from({ length: 3 + Math.floor(random() * 6) }, () => pick(SYLLABLES) + pick(SYLLABLES) + pick(SYLLABLES));
    const end = start + words.length * 0.35;
    cues.push({ start, end, text: words.join(' ') });
    // Mostly quick answers, now and then a scene without a word.
    start = end + 0.3 + random() * 3 + (random() < 0.05 ? 25 : 0);
  }
  return cues;
}

/** The words heard in the stretch of a film from `start`, given the caption that fits it. */
export function wordsHeard(cues, start, length = 30) {
  return cues.flatMap(({ start: at, text }) =>
    text
      .split(' ')
      .map((word, i) => ({ at: at + i * 0.35, text: ` ${word}` }))
      .filter((word) => word.at >= start && word.at < start + length)
  );
}

/** The same caption with every time changed. */
export const retimed = (cues, change) =>
  cues.map((cue) => ({ ...cue, start: change(cue.start), end: change(cue.end) }));

export function toSrt(cues) {
  const time = (seconds) => {
    const ms = Math.round(seconds * 1000);
    const two = (n) => String(Math.floor(n)).padStart(2, '0');
    return `${two(ms / 3600000)}:${two((ms / 60000) % 60)}:${two((ms / 1000) % 60)},${String(ms % 1000).padStart(3, '0')}`;
  };
  return cues.map(({ start, end, text }, i) => `${i + 1}\n${time(start)} --> ${time(end)}\n${text}\n`).join('\n');
}
