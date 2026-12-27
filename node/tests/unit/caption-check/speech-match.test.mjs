import { describe, it, expect } from '@jest/globals';
import { indexCaption, locateSample, MIN_WORDS_HEARD } from '../../../components/caption-check/domain/speech-match.mjs';
import { madeUpCaption, retimed, wordsHeard } from '../../helpers/madeUpFilm.mjs';

const film = madeUpCaption(1, 3000);
const heard = wordsHeard(film, 1000, 60);

describe('locateSample', () => {
  it.each([0, 14.5, -13, 700])('finds a caption that is %d seconds late', (late) => {
    const { offset, wordsHeard: count } = locateSample(heard, indexCaption(retimed(film, (at) => at + late)));
    expect(count).toBeGreaterThanOrEqual(MIN_WORDS_HEARD);
    expect(offset).toBeCloseTo(late, 1);
  });

  it('does not find what is heard in the caption of something else', () => {
    expect(locateSample(heard, indexCaption(madeUpCaption(2, 3000)))).toMatchObject({ offset: null });
  });

  it('finds it although a third of the words were misheard', () => {
    const misheard = heard.map((word, i) => (i % 9 < 3 ? { ...word, text: ' mumble' } : word));
    expect(locateSample(misheard, indexCaption(film)).offset).toBeCloseTo(0, 0);
  });

  it('is not misled by a first word that was timed to the pause before it', () => {
    const early = heard.map((word, i) => (i === 0 || word.at - heard[i - 1].at > 1 ? { ...word, at: word.at - 4 } : word));
    expect(Math.abs(locateSample(early, indexCaption(film)).offset)).toBeLessThan(0.5);
  });

  it('does not count the sounds whisper describes as words', () => {
    const sounds = [' (door', ' closes', ' slowly)', ' [music]'].map((text, i) => ({ at: i, text }));
    expect(locateSample(sounds, indexCaption(film))).toMatchObject({ wordsHeard: 0, offset: null });
  });
});
