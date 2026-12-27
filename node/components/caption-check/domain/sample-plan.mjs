import { spokenWords } from './caption-text.mjs';

/** Whisper works through sound in blocks of this many seconds, whatever it is given. */
export const SAMPLE_SECONDS = 30;
const SAMPLES = 12;

/** How many more to take where a film has little to say. */
const EXTRA_SAMPLES = 6;

/**
 * Where to listen to a film: evenly spread, in two rounds that interleave. The
 * second is only needed when the first leaves a doubt.
 *
 * @param {number} duration - The video's, in seconds
 * @returns {[number[], number[]]} The second each sample starts at, per round
 */
export function planSamples(duration) {
  // No more samples than fit beside each other, in a very short film.
  const count = Math.min(SAMPLES, Math.floor(duration / SAMPLE_SECONDS));
  const starts = Array.from({ length: count }, (_, i) =>
    Math.round(((i + 0.5) / count) * duration - SAMPLE_SECONDS / 2)
  );
  return [starts.filter((_, i) => i % 2 === 0), starts.filter((_, i) => i % 2 === 1)];
}

/**
 * Where else to listen to a film in which the even samples found little
 * speech: in each part of it, the moment for which the caption has the most
 * words. A caption that is out still has its lines near where they are said,
 * more often than not.
 *
 * @param {Array<{ start: number, end: number, text: string }>} cues
 * @param {number} duration - The video's, in seconds
 * @param {number[]} taken - Where samples were taken already
 * @returns {number[]}
 */
export function planExtraSamples(cues, duration, taken) {
  const words = cues.map(({ text }) => spokenWords(text).length);
  const busiest = new Array(EXTRA_SAMPLES).fill(null);
  cues.forEach(({ start }, first) => {
    if (start + SAMPLE_SECONDS > duration) return;
    if (taken.some((other) => Math.abs(other - start) < SAMPLE_SECONDS)) return;
    let count = 0;
    for (let i = first; i < cues.length && cues[i].start < start + SAMPLE_SECONDS; i++) count += words[i];
    const part = Math.floor((start / duration) * EXTRA_SAMPLES);
    if (count > (busiest[part]?.count ?? 0)) busiest[part] = { start: Math.floor(start), count };
  });
  return busiest.filter(Boolean).map(({ start }) => start);
}
