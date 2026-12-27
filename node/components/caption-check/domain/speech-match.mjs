import { spokenWords } from './caption-text.mjs';

/**
 * Finding what was heard in a film inside its caption.
 *
 * A sample of the film's sound is transcribed with the time of every word.
 * Each run of three words heard is looked up in the whole caption; where the
 * caption has the same three, the two times give an offset. In a caption of
 * this film most runs agree on one offset, whatever it is: that is how a
 * caption that is minutes out is still recognised. In a caption of something
 * else the few runs that match by chance agree on nothing.
 */

const RUN = 3;
/** A run found in more places than this says nothing about where the sample is. */
const MAX_PLACES = 8;
/** Runs whose offsets lie within this many seconds are taken to agree. */
const AGREE_WITHIN = 1.5;
/** How long a word takes to say, to place the words of a cue within it. */
const WORD_SECONDS = 0.35;

/** Fewer words than this and a sample cannot tell anything. */
export const MIN_WORDS_HEARD = 15;
/** The share of the words heard that must be in the caption, in one place. */
const MIN_SHARE = 0.18;
const MIN_WORDS_FOUND = 7;

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

/** Every run of words in a caption, with the time and place of each occurrence. */
export function indexCaption(cues) {
  const words = [];
  for (const cue of cues) {
    const spoken = spokenWords(cue.text);
    const pace = Math.min(WORD_SECONDS, Math.max(cue.end - cue.start, 0.1) / Math.max(spoken.length, 1));
    spoken.forEach((word, position) => {
      words.push({ word, at: cue.start + position * pace, opensCue: position === 0 });
    });
  }

  const runs = new Map();
  for (let i = 0; i + RUN <= words.length; i++) {
    const run = words.slice(i, i + RUN).map(({ word }) => word).join(' ');
    if (!runs.has(run)) runs.set(run, []);
    // The time of its last word: see locateSample.
    runs.get(run).push({ at: words[i + RUN - 1].at, opensCue: words[i].opensCue });
  }
  return runs;
}

/** The words spoken in a sample. Whisper also describes sounds, "(door closes)", a word at a time. */
function wordsSpoken(heard) {
  const words = [];
  let inBrackets = false;
  for (const { at, text } of heard) {
    if (/[([]/.test(text)) inBrackets = true;
    if (!inBrackets) words.push(...spokenWords(text).map((word) => ({ at, word })));
    if (/[)\]]/.test(text)) inBrackets = false;
  }
  return words;
}

/**
 * Where one sample is in the caption.
 *
 * @param {Array<{ at: number, text: string }>} heard - Words heard, with their time in the film
 * @param {Map} runs - From indexCaption
 * @returns {{ wordsHeard: number, wordsFound: number, offset: number|null }} `offset` is the
 *   caption's time minus the film's: positive when the caption is late. Null when the sample
 *   was not found.
 */
export function locateSample(heard, runs) {
  const words = wordsSpoken(heard);

  const matches = [];
  for (let i = 0; i + RUN <= words.length; i++) {
    const places = runs.get(words.slice(i, i + RUN).map(({ word }) => word).join(' '));
    if (!places || places.length > MAX_PLACES) continue;
    // Whisper lets the first word after a pause begin during the pause, so a run
    // is timed by its last word.
    const { at } = words[i + RUN - 1];
    for (const place of places) matches.push({ from: i, offset: place.at - at, opensCue: place.opensCue });
  }
  matches.sort((a, b) => a.offset - b.offset);

  // The stretch of offsets, AGREE_WITHIN wide, that covers the most words heard.
  let best = { found: 0, matches: [] };
  for (let first = 0, last = 0; first < matches.length; first++) {
    while (last < matches.length && matches[last].offset - matches[first].offset <= AGREE_WITHIN) last++;
    if ((last - first) * RUN <= best.found) continue; // cannot cover more
    const agreeing = matches.slice(first, last);
    const found = new Set(agreeing.flatMap(({ from }) => [from, from + 1, from + 2])).size;
    if (found > best.found) best = { found, matches: agreeing };
  }

  const isFound = best.found >= MIN_WORDS_FOUND && best.found / words.length >= MIN_SHARE;
  // The start of a cue is exact; words further in are placed by guesswork.
  const exact = best.matches.filter(({ opensCue }) => opensCue);
  return {
    wordsHeard: words.length,
    wordsFound: best.found,
    offset: isFound ? median((exact.length >= 2 ? exact : best.matches).map(({ offset }) => offset)) : null,
  };
}
