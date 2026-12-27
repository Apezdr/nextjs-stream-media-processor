import { describe, it, expect } from '@jest/globals';
import { comparePartsByTiming } from '../../../components/caption-check/domain/timing-match.mjs';
import { madeUpCaption, retimed } from '../../helpers/madeUpFilm.mjs';

const film = madeUpCaption(1, 3000);

describe('comparePartsByTiming', () => {
  it.each([0, 20, -45])('finds a caption that is %d seconds late', async (late) => {
    const points = await comparePartsByTiming(retimed(film, (at) => at + late), film);
    expect(points).toHaveLength(10);
    for (const { offset } of points) expect(offset).toBeCloseTo(late, 0);
  });

  it('finds a caption made for a film that runs 4% faster', async () => {
    const points = await comparePartsByTiming(retimed(film, (at) => (at * 24) / 25), film);
    for (const { at, offset } of points) expect(Math.abs(offset + at / 25)).toBeLessThan(0.5);
  });

  it('finds the two amounts a caption of another cut is out by', async () => {
    const points = await comparePartsByTiming(retimed(film, (at) => (at < 1500 ? at : at + 60)), film);
    expect(points[0].offset).toBeCloseTo(0, 0);
    expect(points[9].offset).toBeCloseTo(60, 0);
  });

  it('finds nothing in the caption of something else', async () => {
    const points = await comparePartsByTiming(madeUpCaption(2, 3000), film);
    expect(points.filter(({ offset }) => offset !== null).length).toBeLessThanOrEqual(1);
  });
});
