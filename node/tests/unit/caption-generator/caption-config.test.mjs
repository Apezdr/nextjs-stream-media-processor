import { describe, it, expect, beforeEach, jest } from '@jest/globals';

const findOne = jest.fn();
const insertOne = jest.fn();
jest.unstable_mockModule('../../../database.mjs', () => ({
  getAppConfigDb: async () => ({ collection: () => ({ findOne, insertOne }) })
}));

const { getAutoCaptionsConfig, isLanguageEnabled } = await import(
  '../../../components/caption-generator/data-access/caption-config.mjs'
);

const stored = (value) => findOne.mockResolvedValue({ name: 'autoCaptions', value });

describe('getAutoCaptionsConfig', () => {
  beforeEach(() => {
    findOne.mockReset();
    insertOne.mockReset();
  });

  it('gives an English-only model English alone, and names what it dropped', async () => {
    stored({ enabled: true, languages: ['en', 'es'], model: 'small.en' });
    expect(await getAutoCaptionsConfig()).toMatchObject({ languages: ['en'], unsupportedLanguages: ['es'] });
    expect(await isLanguageEnabled('es')).toBe(false);
    expect(await isLanguageEnabled('en')).toBe(true);
  });

  it('gives a multilingual model every chosen language', async () => {
    stored({ enabled: true, languages: ['en', 'es'], model: 'large-v3-turbo-q5_0' });
    expect(await getAutoCaptionsConfig()).toMatchObject({ languages: ['en', 'es'], unsupportedLanguages: [] });
    expect(await isLanguageEnabled('es')).toBe(true);
  });

  it('offers no language on a server that cannot run the model', async () => {
    stored({ enabled: true, languages: ['en'], model: 'not/a/model' });
    expect(await getAutoCaptionsConfig()).toMatchObject({ enabled: true, languages: [] });
    expect(await isLanguageEnabled('en')).toBe(false);
  });

  it('seeds the defaults alone: what it works out is never stored', async () => {
    findOne.mockResolvedValue(null);
    const config = await getAutoCaptionsConfig();
    expect(config).toEqual({
      enabled: false, languages: ['en'], unsupportedLanguages: [], model: 'base.en', threads: 4
    });
    expect(insertOne).toHaveBeenCalledWith({
      name: 'autoCaptions',
      value: { enabled: false, languages: ['en'], model: 'base.en', threads: 4 }
    });
  });
});
