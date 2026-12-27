import { describe, it, expect, afterEach, jest } from '@jest/globals';
import {
  CAPTION_MODELS,
  isEnglishOnlyModel,
  isModelName,
  modelProblem,
  modelWarning,
  selectableModels,
  splitLanguagesForModel
} from '../../../components/caption-generator/domain/caption-models.mjs';

const MB = 1024 * 1024;

describe('model names', () => {
  it.each(['base.en', 'small.en', 'large-v3-turbo-q5_0', 'medium.en-q5_0'])('accepts %s', (name) => {
    expect(isModelName(name)).toBe(true);
  });

  it.each(['', '../x', 'a/b', 'a\\b', '.en', 'base.en?x=1', 'base en', null, undefined, 3])('refuses %p', (name) => {
    expect(isModelName(name)).toBe(false);
    expect(modelProblem(name)).toMatch(/is not a Whisper model name/);
  });

  it.each([
    ['base.en', true],
    ['small.en-q5_1', true],
    ['large-v3-turbo-q5_0', false],
    ['medium', false],
    ['base.encoder', false]
  ])('%s knows only English: %p', (name, expected) => {
    expect(isEnglishOnlyModel(name)).toBe(expected);
  });
});

describe('splitLanguagesForModel', () => {
  it('leaves an English-only model with English', () => {
    expect(splitLanguagesForModel('small.en', ['es', 'en', 'fr'])).toEqual({
      languages: ['en'],
      unsupportedLanguages: ['es', 'fr']
    });
  });

  it('leaves a multilingual model every language, in order', () => {
    expect(splitLanguagesForModel('large-v3-turbo-q5_0', ['es', 'en'])).toEqual({
      languages: ['es', 'en'],
      unsupportedLanguages: []
    });
  });

  it('reads anything but a list as no languages', () => {
    expect(splitLanguagesForModel('base.en', undefined)).toEqual({ languages: [], unsupportedLanguages: [] });
  });
});

describe('modelProblem', () => {
  const backend = process.env.WHISPER_GPU_BACKEND;
  const limitTo = (bytes) => jest.spyOn(process, 'constrainedMemory').mockReturnValue(bytes);

  afterEach(() => {
    jest.restoreAllMocks();
    if (backend === undefined) delete process.env.WHISPER_GPU_BACKEND;
    else process.env.WHISPER_GPU_BACKEND = backend;
  });

  it('refuses a model that needs more than the memory limit, and says both figures', () => {
    process.env.WHISPER_GPU_BACKEND = 'none';
    limitTo(448 * MB);
    expect(modelProblem('base.en')).toBeNull();
    expect(modelProblem('small.en')).toMatch(/^Needs about \d+ MB of memory; this server allows 448 MB$/);
  });

  it('counts what the job needs on top of the model', () => {
    process.env.WHISPER_GPU_BACKEND = 'none';
    limitTo(448 * MB);
    expect(modelProblem('base.en', 78 * MB)).toBeNull();
    expect(modelProblem('base.en', 79 * MB)).toMatch(/^Needs about 449 MB of memory/);
  });

  it('refuses nothing where the memory has no limit (0, or an enormous number)', () => {
    process.env.WHISPER_GPU_BACKEND = 'none';
    for (const unlimited of [0, 18446744073709552000]) {
      limitTo(unlimited);
      for (const { name } of CAPTION_MODELS) expect(modelProblem(name)).toBeNull();
    }
  });

  it('does not judge a GPU server by its RAM', () => {
    process.env.WHISPER_GPU_BACKEND = 'vulkan';
    limitTo(448 * MB);
    expect(modelProblem('small.en')).toBeNull();
  });

  it('lets a model it has no figures for through', () => {
    process.env.WHISPER_GPU_BACKEND = 'none';
    limitTo(448 * MB);
    expect(modelProblem('medium.en')).toBeNull();
  });
});

describe('modelWarning', () => {
  const backend = process.env.WHISPER_GPU_BACKEND;
  afterEach(() => {
    if (backend === undefined) delete process.env.WHISPER_GPU_BACKEND;
    else process.env.WHISPER_GPU_BACKEND = backend;
  });
  const warned = () => CAPTION_MODELS.filter(modelWarning).map((model) => model.name);

  it('warns of the large model where there is no GPU, and of nothing where there is', () => {
    process.env.WHISPER_GPU_BACKEND = 'none';
    expect(warned()).toEqual(['large-v3-turbo-q5_0']);
    process.env.WHISPER_GPU_BACKEND = 'vulkan';
    expect(warned()).toEqual([]);
  });
});

describe('selectableModels', () => {
  const names = (configured) => selectableModels(configured).map((model) => model.name);
  const catalog = CAPTION_MODELS.map((model) => model.name);

  it('is the catalog, plus a hand-set model it does not list', () => {
    expect(names('base.en')).toEqual(catalog);
    expect(names('medium.en')).toEqual([...catalog, 'medium.en']);
  });

  it('never lists what is not a model name', () => {
    expect(names('../x')).toEqual(catalog);
    expect(names(undefined)).toEqual(catalog);
  });
});
