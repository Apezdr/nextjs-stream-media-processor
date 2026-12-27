import { describe, it, expect } from '@jest/globals';
import { judge, wouldReject } from '../../../components/caption-check/domain/verdict.mjs';

const DURATION = 6000;
/** Points spread over the film: a number is an offset, X nothing found, E no caption there, - no speech. */
function points(...offsets) {
  return offsets.map((offset, i) => ({
    at: ((i + 0.5) / offsets.length) * DURATION,
    usable: offset !== '-',
    offset: typeof offset === 'number' ? offset : null,
    empty: offset === 'E',
  }));
}
const verdictOf = (...offsets) => judge({ points: points(...offsets), lastCueEnd: DURATION - 300, duration: DURATION });
const drifting = (speed, shift = 0) =>
  points(...new Array(12).fill(0)).map((point) => ({ ...point, offset: point.at * (speed - 1) + shift }));

describe('judge', () => {
  it.each([
    ['fits', [0.2, 0.9, 0.5, 0, -0.1, 0.1, 1, 0.1]],
    ['fits', [0.3, 'X', -0.1, 0.2, '-', 0.2, -0.9, 'E']], // songs, mishearings, a line left out
    ['fits', [0.2, 0.2, '-', 2.7, -0.2, 0.8, 0.5, -1664]], // a chance match far away
    ['fits', [1.7, 0.3, 0, 0.4, 0.2]], // one point off is no other speed
    ['fits', [0, -0.4, -0.1, 0, 2.2, 0, 0.1, -0.3, 0, -0.1, 1.3, 0]], // two here and there, right in between
    ['shifted', [14.8, 14.1, 14.7, '-', 15.1, 'X', 14.4]],
    ['shifted', [-13.7, -13.7, -13.5, -13.9]],
    ['other-cut', [0, 0.1, -0.2, 0.2, 0.1, 24.4, 24.4, 40.8, 40.8]],
    ['other-cut', [0, 0.1, -0.2, 3.1, 'X', 3.2, 0.1, 0, 0.2, 0.1]], // out for one stretch only
    ['other-cut', [54, 9.8, 44.3, 13.7, 'X', -112.1, -133.3, 'X', -82.6]],
    ['other-text', ['X', 'X', 'X', '-', 'X', 'X']],
    ['other-text', [-540, 'X', 'X', 'X', 'X', 'X', 'X', 'X']],
    ['other-text', ['E', 'E', 'E', 'E', 'E']],
    ['incomplete', [0.1, 0.2, 'E', 0.3, 'E', 0.1, 'E']],
    ['too-little', ['-', 0.6, '-', '-', -1, '-', '-']],
  ])('%s: %j', (verdict, offsets) => {
    expect(verdictOf(...offsets).verdict).toBe(verdict);
  });

  it.each([
    ['4% slow', 25 / 24, 0],
    ['4% fast', 24 / 25, 30],
    ['a tenth of a percent fast, right in the middle', 23.976 / 24, 3],
  ])('speed: %s', (_name, speed, shift) => {
    expect(judge({ points: drifting(speed, shift), duration: DURATION }).verdict).toBe('speed');
  });

  it('says in the summary how far out it is', () => {
    expect(verdictOf(14.8, 14.1, 14.7, 15.1).summary).toBe('It is 14.8 seconds late all the way through');
    expect(judge({ points: drifting(24 / 25), duration: DURATION }).summary).toBe(
      'It runs at another speed: on time at the start, 240 seconds early at the end'
    );
  });

  it('other-cut: it goes on long after the video ended', () => {
    const fits = points(0, 0, 0, 0, 0);
    expect(judge({ points: fits, lastCueEnd: DURATION + 45, duration: DURATION }).verdict).toBe('fits');
    expect(judge({ points: fits, lastCueEnd: DURATION + 900, duration: DURATION }).verdict).toBe('other-cut');
  });
});

describe('wouldReject', () => {
  it('is only for what was found to be wrong', () => {
    const verdicts = ['fits', 'other-text', 'other-cut', 'speed', 'shifted', 'incomplete', 'too-little', 'unchecked', 'failed'];
    expect(verdicts.filter(wouldReject)).toEqual(['other-text', 'other-cut', 'speed', 'shifted', 'incomplete']);
  });
});
