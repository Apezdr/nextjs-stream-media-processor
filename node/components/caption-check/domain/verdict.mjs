/**
 * What a caption's offsets say about it.
 *
 * Both ways of looking at a caption (speech-match.mjs, timing-match.mjs) end
 * in the same thing: a list of points in the film, each with how late the
 * caption is there, or with nothing where the caption did not fit.
 */

/** Off by less than this, in seconds, is not worth anyone's trouble. */
export const TOLERANCE = 2;
/** How far a point may lie from the rest and still tell the same story. */
const SCATTER = 1;
/** Fewer usable points than this and nothing is said. */
export const MIN_POINTS = 4;
/** With fewer than this share of the points found, the caption is of something else. */
const MIN_FOUND = 0.3;

/**
 * The speeds a caption can be wrong by: one made for another frame rate. A
 * caption for the 4% faster European version runs at 24/25 of the film's time.
 */
export const SPEEDS = [1, 24 / 23.976, 23.976 / 24, 25 / 24, 24 / 25, 25 / 23.976, 23.976 / 25];

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

/** The shift that explains the most points at one speed: caption time = film time x speed + shift. */
function explainAt(speed, points) {
  let best = { count: 0 };
  const rests = points.map(({ at, offset }) => at + offset - at * speed);
  // Any point may be the odd one out, so each gets to propose the shift.
  for (const proposal of rests) {
    const agreeing = rests.filter((rest) => Math.abs(rest - proposal) <= SCATTER);
    if (agreeing.length > best.count) best = { speed, shift: median(agreeing), count: agreeing.length };
  }
  return best;
}

/** Another speed is only believed when it explains what the right one leaves unexplained. */
function explain(points) {
  const [usual, ...others] = SPEEDS.map((speed) => explainAt(speed, points));
  const other = others.reduce((best, candidate) => (candidate.count > best.count ? candidate : best));
  return other.count >= usual.count + 2 ? other : usual;
}

const minutes = (seconds) => Math.round(seconds / 60);
const lateness = (offset) =>
  Math.abs(offset) < 0.05
    ? 'on time'
    : `${Math.abs(offset).toFixed(1).replace(/\.0$/, '')} seconds ${offset > 0 ? 'late' : 'early'}`;

/**
 * @param {Object} params
 * @param {Array<{ at: number, usable: boolean, offset: number|null, empty?: boolean }>} params.points
 *   In the film's order. `empty`: there is speech at this point and the caption has no cue anywhere near it
 * @param {number|null} params.lastCueEnd - In seconds
 * @param {number|null} params.duration - The video's, in seconds
 * @returns {{ verdict: string, summary: string }} The verdict is one of
 *   'fits'
 *   'other-text'  the caption's words or rhythm are not this film's
 *   'other-cut'   it fits, but by a different amount in different places
 *   'speed'       it runs faster or slower than the film
 *   'shifted'     it is out by the same amount all the way
 *   'incomplete'  part of the film has speech and no caption
 *   'too-little'  not enough of the film could be compared to say
 */
export function judge({ points, lastCueEnd = null, duration = null }) {
  const usable = points.filter((point) => point.usable);
  if (usable.length < MIN_POINTS) {
    return { verdict: 'too-little', summary: 'Too little speech to tell' };
  }

  const found = usable.filter(({ offset }) => offset !== null);
  const missing = usable.filter(({ offset, empty }) => offset === null && empty);
  const share = `${found.length} of ${usable.length} places`;

  if (found.length < 2 || found.length / (usable.length - missing.length || 1) < MIN_FOUND) {
    return { verdict: 'other-text', summary: `Its lines were found in ${share} looked at: it seems to belong to something else` };
  }

  const { speed, shift } = explain(found);
  const end = duration ?? Math.max(...points.map(({ at }) => at));
  const atStart = shift;
  const atEnd = end * (speed - 1) + shift;
  const worst = Math.abs(atEnd) > Math.abs(atStart) ? atEnd : atStart;

  // Another cut is out by one amount for a while, then by another. A point that
  // differs from the ones before and after it is a mishearing more often than
  // that, however many of those a film has.
  const differs = found.map(({ at, offset }) => Math.abs(at + offset - at * speed - shift) > SCATTER);
  const others = found.filter((_, i) => differs[i]);
  const agrees = (i, j) => differs[j] && Math.abs(found[i].offset - found[j].offset) <= 2 * SCATTER;
  const jumped = found.filter((_, i) => differs[i] && (agrees(i, i - 1) || agrees(i, i + 1)));
  // Nor can one amount be given for a caption that is out by another nearly everywhere.
  const differing = others.length >= found.length / 2 ? others : jumped;
  const offsets = [shift, ...differing.map(({ offset }) => offset)];
  if (differing.length >= 2 && offsets.some((offset) => Math.abs(offset) > TOLERANCE)) {
    const spread = `from ${lateness(Math.min(...offsets))} to ${lateness(Math.max(...offsets))}`;
    return { verdict: 'other-cut', summary: `Its timing changes along the way, ${spread}: it seems made for another version` };
  }
  if (speed !== 1 && Math.abs(atEnd - atStart) > TOLERANCE && Math.abs(worst) > TOLERANCE) {
    return { verdict: 'speed', summary: `It runs at another speed: ${lateness(atStart)} at the start, ${lateness(atEnd)} at the end` };
  }
  const usual = median(found.map(({ offset }) => offset));
  if (Math.abs(usual) > TOLERANCE) {
    return { verdict: 'shifted', summary: `It is ${lateness(usual)} all the way through` };
  }
  if (missing.length >= 2) {
    const places = missing.map(({ at }) => `${minutes(at)} min`).join(', ');
    return { verdict: 'incomplete', summary: `There is speech but no caption at ${places}` };
  }
  if (duration !== null && lastCueEnd !== null && lastCueEnd > duration + 60) {
    return { verdict: 'other-cut', summary: `It goes on for ${minutes(lastCueEnd - duration)} min after the video ends` };
  }
  return { verdict: 'fits', summary: `It fits: ${share} compared` };
}

const FAULTS = new Set(['other-text', 'other-cut', 'speed', 'shifted', 'incomplete']);

/** Whether a caption with this verdict should not have been kept. */
export function wouldReject(verdict) {
  return FAULTS.has(verdict);
}
