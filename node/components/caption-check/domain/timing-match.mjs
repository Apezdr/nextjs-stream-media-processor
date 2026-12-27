/**
 * Comparing a caption with another of the same film by timing alone.
 *
 * A Spanish caption of an English film cannot be compared with what is heard,
 * but people speak when they speak: its cues come and go with those of the
 * English caption. Each part of the film is slid along the other caption until
 * the two agree best, which gives an offset for that part.
 *
 * A caption that runs at another speed drifts within a part as well, and then
 * agrees with nothing for long. So it is also tried at each of the speeds a
 * caption can be wrong by, and the one that agrees best is taken.
 */

import { setImmediate as nextTurn } from 'timers/promises';
import { SPEEDS } from './verdict.mjs';

const STEPS_PER_SECOND = 5;
const PARTS = 10;
/** How far a part is slid, in seconds, either way. */
const REACH = 900;
/** The least correlation (1 is identical) that counts as the same dialogue. */
const MIN_AGREEMENT = 0.35;
/** A part with less than this share of its time captioned says nothing. */
const MIN_CAPTIONED = 0.05;
/** When this share of the parts agree this well, the speed is right as it is. */
const PLAINLY_AGREES = 0.7;

/** How many of the first n steps have a cue on screen, for every n. */
function captionedSteps(cues, length) {
  const shown = new Uint8Array(length);
  for (const { start, end } of cues) {
    // A cue left standing for ever would hide the rhythm of the rest.
    shown.fill(1, Math.floor(start * STEPS_PER_SECOND), Math.floor(Math.min(end, start + 10) * STEPS_PER_SECOND));
  }
  const total = new Int32Array(length + 1);
  for (let i = 0; i < length; i++) total[i + 1] = total[i] + shown[i];
  return total;
}

/** The parts of the film that say something, each as the stretches in which the reference shows a cue. */
function partsOf(reference) {
  const from = reference[0].start;
  const until = reference.at(-1).end;
  const shown = captionedSteps(reference, Math.ceil(until * STEPS_PER_SECOND) + 1);
  return Array.from({ length: PARTS }, (_, part) => {
    const begin = Math.floor((from + ((until - from) * part) / PARTS) * STEPS_PER_SECOND);
    const end = Math.floor((from + ((until - from) * (part + 1)) / PARTS) * STEPS_PER_SECOND);
    const steps = end - begin;
    const on = shown[end] - shown[begin];
    const stretches = [];
    for (let step = begin; step < end; step++) {
      if (shown[step + 1] === shown[step]) continue;
      if (stretches.at(-1)?.[1] === step) stretches.at(-1)[1] = step + 1;
      else stretches.push([step, step + 1]);
    }
    const usable = on >= steps * MIN_CAPTIONED && on < steps;
    return { at: (begin + end) / 2 / STEPS_PER_SECOND, begin, end, steps, on, stretches, usable };
  });
}

/** Where one part agrees best with a caption, and how well: 0 where it agrees with nothing. */
function slide({ begin, end, steps, on, stretches }, theirs) {
  const last = theirs.length - 1;
  const clamp = (step) => (step < 0 ? 0 : step > last ? last : step);
  const { sqrt } = Math;
  let best = { agreement: 0, offset: null };
  for (let shift = -REACH * STEPS_PER_SECOND; shift <= REACH * STEPS_PER_SECOND; shift++) {
    const theirOn = theirs[clamp(end + shift)] - theirs[clamp(begin + shift)];
    if (theirOn === 0 || theirOn === steps) continue;
    let both = 0;
    for (const [a, b] of stretches) both += theirs[clamp(b + shift)] - theirs[clamp(a + shift)];
    const agreement = (steps * both - on * theirOn) / sqrt(on * (steps - on) * theirOn * (steps - theirOn));
    if (agreement >= MIN_AGREEMENT && agreement > best.agreement) best = { agreement, offset: shift / STEPS_PER_SECOND };
  }
  return best;
}

/**
 * @param {Array<{ start: number, end: number }>} cues - The caption in question
 * @param {Array<{ start: number, end: number }>} reference - One known to fit the film
 * @returns {Promise<Array<{ at: number, usable: boolean, offset: number|null }>>} One entry per
 *   part of the film: `at` its middle, `offset` as in speech-match.mjs, null where nothing agreed
 */
export async function comparePartsByTiming(cues, reference) {
  const parts = partsOf(reference);
  const usable = parts.filter((part) => part.usable);

  let best = null;
  for (const speed of SPEEDS) {
    const atSpeed = cues.map(({ start, end }) => ({ start: start / speed, end: end / speed }));
    const theirs = captionedSteps(atSpeed, Math.ceil(atSpeed.at(-1).end * STEPS_PER_SECOND) + 1);
    const found = new Map();
    for (const part of usable) {
      found.set(part, slide(part, theirs));
      await nextTurn(); // a film takes a while, and the server has others to answer
    }
    const agreement = [...found.values()].reduce((sum, each) => sum + each.agreement, 0);
    if (!best || agreement > best.agreement) best = { speed, found, agreement };
    if (speed === 1 && agreement >= PLAINLY_AGREES * usable.length) break;
  }

  return parts.map((part) => {
    const offset = best.found.get(part)?.offset ?? null;
    return {
      at: part.at,
      usable: part.usable,
      // Back from the caption at the film's speed to the caption as it is.
      offset: offset === null ? null : (part.at + offset) * best.speed - part.at,
    };
  });
}
