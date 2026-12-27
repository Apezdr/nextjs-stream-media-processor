/**
 * The pass over the captions that arrived: which are checked, against what,
 * and what goes on record. The files are real; the film's sound is made up
 * (tests/helpers/madeUpFilm.mjs) and handed out where whisper-cli would hear it.
 */

import { describe, it, expect, beforeEach, afterAll, jest } from '@jest/globals';
import { promises as fs } from 'fs';
import { join } from 'path';
import os from 'os';
import { madeUpCaption, retimed, toSrt, wordsHeard } from '../../helpers/madeUpFilm.mjs';

const DURATION = 6000;
const FILM = madeUpCaption(1, DURATION);
const MINUTE = 60 * 1000;
const START = Date.parse('2026-12-01T12:00:00.000Z');

const root = await fs.mkdtemp(join(os.tmpdir(), 'caption-check-'));
process.env.BASE_PATH = root;
const folder = join(root, 'movies', 'A Film');

// The blurhash worker pool of utils/utils.mjs, which would keep Jest running.
jest.unstable_mockModule('piscina', () => ({ default: class { on() {} } }));

let config;
jest.unstable_mockModule('../../../components/caption-check/data-access/check-config.mjs', () => ({
  getCaptionCheckConfig: async () => config,
}));

let model;
jest.unstable_mockModule('../../../components/caption-generator/index.mjs', () => ({
  CAPTIONS_TMP_DIR: join(root, 'tmp'),
  getAutoCaptionsConfig: async () => ({ model, threads: 2 }),
}));

// Which part of the film each WAV holds, for whisper to hear.
const extracted = new Map();
let soundEnds;
const extractAudio = jest.fn(async (_video, wavPath, track, part) => {
  extracted.set(wavPath, { ...part, track });
  await fs.writeFile(wavPath, Buffer.alloc(part.start < soundEnds ? 100_000 : 78));
});
jest.unstable_mockModule('../../../components/caption-generator/domain/audio-extractor.mjs', () => ({ extractAudio }));
const transcribeWords = jest.fn();
jest.unstable_mockModule('../../../lib/whisper.mjs', () => ({
  transcribeWords,
  inspect: async () => ({ binaryPresent: true }),
}));
/** What is said on a track, by its index; the film's own lines on one not named here. */
let saidOn;
const hear = async ({ wavPaths }) =>
  wavPaths.map((wavPath) => {
    const { start, length, track } = extracted.get(wavPath);
    return wordsHeard(saidOn[track] ?? FILM, start, length).map(({ at, text }) => ({ at: at - start, text }));
  });

let tracks;
jest.unstable_mockModule('../../../ffmpeg/ffprobe.mjs', () => ({
  getAudioTracks: async () => tracks,
  getVideoDuration: async () => DURATION,
}));

// What the scanner recorded, by file name.
let library;
let originalLanguage;
let generation;
jest.unstable_mockModule('../../../sqliteDatabase.mjs', () => ({
  getMediaTableGeneration: () => generation,
}));
jest.unstable_mockModule('../../../sqlite/libraryCaptions.mjs', () => ({
  listCaptionsSince: async (from) => [...library.values()].filter(({ modified }) => modified >= from),
}));

let records;
let since;
jest.unstable_mockModule('../../../sqlite/captionChecks.mjs', () => ({
  listChecks: async () => [...records.values()],
  saveCheck: async (check) => void records.set(check.path, check),
  deleteCheck: async (path) => void records.delete(path),
  getCheckingSince: async () => since,
  setCheckingSince: async (value) => void (since = value),
}));

const enqueueTask = jest.fn(async (_type, _name, run) => run());
jest.unstable_mockModule('../../../lib/taskManager.mjs', () => ({
  TaskType: { CAPTION_GENERATE: 5.5 },
  enqueueTask,
}));

const { checkNewCaptions, getCaptionCheckReport, _resetStateForTests } = await import(
  '../../../components/caption-check/entry-points/caption-checker.mjs'
);

const pathOf = (file) => `movies/A Film/${file}`;
const verdicts = () => Object.fromEntries([...records].map(([path, { verdict }]) => [path.split('/').pop(), verdict]));

/** A caption file turns up in the film's folder, and the scanner records it. */
async function arrive(file, cues, minute) {
  const modified = new Date(START + minute * MINUTE);
  const path = join(folder, file);
  await fs.writeFile(path, toSrt(cues));
  await fs.utimes(path, modified, modified);
  library.set(file, {
    path: pathOf(file), mediaType: 'movie', title: 'A Film', season: null, episode: null, originalLanguage,
    language: { en: 'en', es: 'es', fr: 'fr' }[file.split('.')[1]], modified: modified.toISOString(),
  });
  generation++;
}

async function leave(file) {
  await fs.unlink(join(folder, file));
  library.delete(file);
  generation++;
}

const pass = (minute) => checkNewCaptions(START + minute * MINUTE);

beforeEach(async () => {
  jest.clearAllMocks();
  _resetStateForTests();
  transcribeWords.mockImplementation(hear);
  config = { enabled: true };
  model = 'small.en';
  tracks = [{ index: 1, language: 'eng' }];
  generation = 1;
  records = new Map();
  since = null;
  library = new Map();
  originalLanguage = 'en';
  soundEnds = DURATION;
  saidOn = {};
  await fs.rm(folder, { recursive: true, force: true });
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(join(folder, 'film.mkv'), '');
});
afterAll(() => fs.rm(root, { recursive: true, force: true }));

describe('which captions are checked', () => {
  it('none while the check is off', async () => {
    config = { enabled: false };
    await arrive('film.en.srt', FILM, 1);
    await pass(60);
    expect(records.size).toBe(0);
    expect(since).toBeNull();
  });

  it('those that arrive after it was turned on, once they have been left alone for a while', async () => {
    await arrive('film.es.srt', FILM, -60);
    await pass(0);
    await arrive('film.en.srt', FILM, 5);
    await pass(10);
    expect(records.size).toBe(0);

    await pass(16);
    expect(verdicts()).toEqual({ 'film.en.srt': 'fits' });
  });

  it('each once, and again when the file is another', async () => {
    await pass(0);
    await arrive('film.en.srt', FILM, 1);
    await pass(20);
    generation++;
    await pass(25);
    expect(enqueueTask).toHaveBeenCalledTimes(1);

    await arrive('film.en.srt', retimed(FILM, (at) => at + 14), 30);
    await pass(45);
    expect(verdicts()).toEqual({ 'film.en.srt': 'shifted' });
    expect(records.get(pathOf('film.en.srt')).attempts).toBe(1);
  });

  it('not those that came while it was off', async () => {
    await pass(0);
    config = { enabled: false };
    await pass(5);
    await arrive('film.en.srt', FILM, 10);
    config = { enabled: true };
    await pass(30);
    await pass(60);
    expect(records.size).toBe(0);
  });

  it('none after it is turned off half way through', async () => {
    await pass(0);
    await arrive('film.en.srt', FILM, 1);
    await arrive('film.en.hi.srt', FILM, 1);
    enqueueTask.mockImplementationOnce(async (_type, _name, run) => {
      await run();
      config = { enabled: false };
    });
    await pass(20);
    expect(records.size).toBe(1);
  });

  it('forgets a file that is gone, but not one whose folder cannot be read', async () => {
    await pass(0);
    await arrive('film.en.srt', madeUpCaption(2, DURATION), 1);
    await pass(20);

    await fs.rename(folder, `${folder} moved`);
    library.clear();
    generation++;
    await pass(25);
    expect(records.size).toBe(1);

    await fs.rename(`${folder} moved`, folder);
    await leave('film.en.srt');
    await pass(30);
    expect(records.size).toBe(0);
  });
});

describe('what is found', () => {
  it('stops listening after one round when all of it fits', async () => {
    await pass(0);
    await arrive('film.en.srt', FILM, 1);
    await pass(20);
    expect(await fs.readdir(join(root, 'tmp'))).toEqual([]);
    expect(transcribeWords).toHaveBeenCalledTimes(1);
    expect(transcribeWords).toHaveBeenCalledWith(
      expect.objectContaining({ modelName: 'small.en', language: 'en', threads: 2 })
    );
    expect(extractAudio.mock.calls.every(([video, , track]) => video.endsWith('film.mkv') && track === 1)).toBe(true);
  });

  it('does without the samples from after the sound ended', async () => {
    soundEnds = DURATION / 2;
    await pass(0);
    await arrive('film.en.srt', FILM, 1);
    await pass(20);
    expect(verdicts()).toEqual({ 'film.en.srt': 'fits' });
    expect(extractAudio.mock.calls.some(([, , , { start }]) => start > soundEnds)).toBe(true);
    const heardFrom = transcribeWords.mock.calls.flatMap(([{ wavPaths }]) => wavPaths.map((path) => extracted.get(path).start));
    expect(Math.max(...heardFrom)).toBeLessThan(soundEnds);
  });

  it('knows the caption of another film', async () => {
    await pass(0);
    await arrive('film.en.srt', madeUpCaption(2, DURATION), 1);
    await pass(20);
    expect(verdicts()).toEqual({ 'film.en.srt': 'other-text' });
  });

  describe('in a film with several tracks in the language', () => {
    const tracksHeard = () => [...new Set(extractAudio.mock.calls.map(([, , track]) => track))];

    beforeEach(async () => {
      tracks = [{ index: 1, language: 'eng' }, { index: 2, language: 'eng', isDefault: true }, { index: 3, language: 'spa' }];
      await pass(0);
    });

    it('listens to the default one alone when the caption fits it', async () => {
      await arrive('film.en.srt', FILM, 1);
      await pass(20);
      expect(verdicts()).toEqual({ 'film.en.srt': 'fits' });
      expect(tracksHeard()).toEqual([2]);
    });

    it('does not take what a narrator says on one of them for the film', async () => {
      saidOn = { 2: madeUpCaption(3, DURATION) };
      await arrive('film.en.srt', FILM, 1);
      await pass(20);
      expect(verdicts()).toEqual({ 'film.en.srt': 'fits' });
      expect(tracksHeard()).toEqual([2, 1]);
    });

    it('nor a narrator who fills the silences for speech without a caption', async () => {
      const isSilent = ({ start }) => start > 1500 && start < 3500;
      const film = FILM.filter((cue) => !isSilent(cue));
      saidOn = { 1: film, 2: [...film, ...madeUpCaption(3, DURATION).filter(isSilent)].sort((a, b) => a.start - b.start) };
      await arrive('film.en.srt', film, 1);
      await pass(20);
      expect(verdicts()).toEqual({ 'film.en.srt': 'fits' });
      expect(tracksHeard()).toEqual([2, 1]);
    });

    it('still knows the caption of another film, which fits none of them', async () => {
      saidOn = { 1: [] };
      await arrive('film.en.srt', madeUpCaption(2, DURATION), 1);
      await pass(20);
      expect(verdicts()).toEqual({ 'film.en.srt': 'other-text' });
      expect(tracksHeard()).toEqual([2, 1]);
    });
  });

  it('does not hold it against a caption that a dub uses other words', async () => {
    originalLanguage = 'ja';
    await pass(0);
    await arrive('film.en.srt', madeUpCaption(2, DURATION), 1);
    await pass(20);
    expect(verdicts()).toEqual({ 'film.en.srt': 'unchecked' });
  });

  it('says so when a file holds no captions', async () => {
    await pass(0);
    await arrive('film.en.srt', [], 1);
    await pass(20);
    expect(verdicts()).toEqual({ 'film.en.srt': 'incomplete' });
  });

  it('compares one in a language nobody speaks with one that fits, which it checks first', async () => {
    await arrive('film.en.srt', FILM, -600); // there long before the check was turned on
    await pass(0);
    await arrive('film.es.srt', retimed(madeUpCaption(1, DURATION), (at) => at - 40), 1);
    await pass(20);
    expect(verdicts()).toEqual({ 'film.en.srt': 'fits', 'film.es.srt': 'shifted' });
  });

  it('looks at one again that had nothing to be compared with, once something fits', async () => {
    await pass(0);
    await arrive('film.es.srt', FILM, 1);
    await pass(20);
    expect(verdicts()).toEqual({ 'film.es.srt': 'unchecked' });

    await arrive('film.en.srt', FILM, 25);
    await pass(40);
    await pass(45);
    expect(verdicts()).toEqual({ 'film.en.srt': 'fits', 'film.es.srt': 'fits' });
  });

  it('tries one three times when the check breaks down', async () => {
    transcribeWords.mockRejectedValue(new Error('whisper-cli exited with code 3'));
    await pass(0);
    await arrive('film.en.srt', FILM, 1);
    for (const minute of [20, 25, 30, 35, 40]) await pass(minute);
    expect(enqueueTask).toHaveBeenCalledTimes(3);
    expect(records.get(pathOf('film.en.srt'))).toMatchObject({
      verdict: 'failed', attempts: 3, summary: 'whisper-cli exited with code 3',
    });
  });

  it('never touches a caption file, whatever it finds', async () => {
    await pass(0);
    await arrive('film.en.srt', madeUpCaption(2, DURATION), 1);
    const before = await fs.readFile(join(folder, 'film.en.srt'));
    await pass(20);
    expect((await fs.readdir(folder)).sort()).toEqual(['film.en.srt', 'film.mkv']);
    expect(await fs.readFile(join(folder, 'film.en.srt'))).toEqual(before);
  });
});

describe('the report', () => {
  it('counts what fits and lists the rest', async () => {
    await pass(0);
    await arrive('film.en.srt', FILM, 1);
    await arrive('film.es.srt', retimed(FILM, (at) => at + 20), 1);
    await arrive('film.fr.srt', FILM, 19);
    await pass(20);

    const report = await getCaptionCheckReport();
    expect(report).toMatchObject({
      enabled: true,
      since: new Date(START).toISOString(),
      problem: null,
      waiting: 1,
      counts: { fits: 1, wouldReject: 1, unchecked: 0 },
    });
    expect(report.items).toEqual([
      expect.objectContaining({
        path: pathOf('film.es.srt'), title: 'A Film', languageName: 'Spanish', verdict: 'shifted', wouldReject: true,
        summary: expect.stringContaining('20 seconds late'),
      }),
    ]);
    expect(report.items[0]).not.toHaveProperty('points');
  });

  it('says why nothing can be checked', async () => {
    model = '../elsewhere';
    await pass(0);
    await arrive('film.en.srt', FILM, 1);
    await pass(20);
    expect(await getCaptionCheckReport()).toMatchObject({
      problem: '"../elsewhere" is not a Whisper model name', waiting: 1,
    });
  });
});
