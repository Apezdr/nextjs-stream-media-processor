import { describe, it, expect } from '@jest/globals';
import { planExtraSamples, planSamples, SAMPLE_SECONDS } from '../../../components/caption-check/domain/sample-plan.mjs';

describe('planSamples', () => {
  it('spreads two interleaving rounds over the film', () => {
    const [first, second] = planSamples(7200);
    expect(first).toHaveLength(6);
    expect(second).toHaveLength(6);
    const all = [...first, ...second].sort((a, b) => a - b);
    expect(all[0]).toBeGreaterThanOrEqual(0);
    expect(all.at(-1) + SAMPLE_SECONDS).toBeLessThanOrEqual(7200);
    expect(all.filter((_, i) => i % 2 === 0)).toEqual(first);
  });

  it('takes no more than fit in a short one', () => {
    expect(planSamples(100).flat()).toHaveLength(3);
    expect(planSamples(20).flat()).toEqual([]);
  });
});

describe('planExtraSamples', () => {
  const cue = (start, words) => ({ start, end: start + 2, text: 'word '.repeat(words) });

  it('takes the wordiest moment of each part of the film', () => {
    expect(planExtraSamples([cue(100, 2), cue(700, 5), cue(705, 5), cue(3500, 3)], 6000, [])).toEqual([700, 3500]);
  });

  it('keeps away from what was heard already, and from the very end', () => {
    expect(planExtraSamples([cue(700, 9), cue(5990, 9)], 6000, [690])).toEqual([]);
  });
});
