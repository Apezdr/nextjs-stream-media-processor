/**
 * Unit tests for the caption-controller orchestration logic:
 * dedupe by (videoPath, lang), skip-if-human-sub, file-already-exists,
 * feature-disabled gating, and which audio track is transcribed.
 *
 * The pipeline body itself (ffmpeg + whisper + write) is mocked — we're
 * testing decision logic, not the actual transcription.
 */

import { describe, it, expect, beforeAll, beforeEach, jest } from '@jest/globals';
import { promises as fs } from 'fs';
import { join } from 'path';
import os from 'os';

// ---- Mocks ----------------------------------------------------------------

// taskManager: capture the queued function and run it on demand
let queuedFn = null;
let queuedResolver = null;
let queuedRejecter = null;
const TaskType = { CAPTION_GENERATE: 5.5 };

jest.unstable_mockModule('../../../lib/taskManager.mjs', () => ({
  TaskType,
  enqueueTask: jest.fn((_type, _name, fn) => {
    queuedFn = fn;
    return new Promise((resolve, reject) => {
      queuedResolver = resolve;
      queuedRejecter = reject;
    });
  }),
  getTaskStatus: jest.fn(() => ({
    activeTasks: [],
    queueSizes: {},
    completionHistory: {}
  }))
}));

// caption-config: stub the settings doc
const mockGetConfig = jest.fn();
const mockIsLangEnabled = jest.fn();
jest.unstable_mockModule(
  '../../../components/caption-generator/data-access/caption-config.mjs',
  () => ({
    getAutoCaptionsConfig: mockGetConfig,
    isLanguageEnabled: mockIsLangEnabled,
    getAutoCaptionsConfigCached: mockGetConfig,
    _resetCacheForTests: () => {}
  })
);

// audio + whisper + ffprobe: no-op
jest.unstable_mockModule(
  '../../../components/caption-generator/domain/audio-extractor.mjs',
  () => ({ extractAudio: jest.fn(async () => {}) })
);
jest.unstable_mockModule('../../../lib/whisper.mjs', () => ({
  transcribe: jest.fn(async () => 'mock-srt-path'),
  ensureModel: jest.fn(async () => '/mock/model'),
  inspect: jest.fn(async () => ({ binaryPresent: true, modelPresent: true })),
  getBinaryPath: () => '/mock/whisper-cli'
}));
const mockGetAudioTracks = jest.fn();
jest.unstable_mockModule('../../../ffmpeg/ffprobe.mjs', () => ({
  getVideoDuration: jest.fn(async () => 60),
  getAudioTracks: mockGetAudioTracks
}));

// process_queue + sqlite stubs — we don't want tests touching real SQLite.
jest.unstable_mockModule('../../../sqlite/processTracking.mjs', () => ({
  createOrUpdateProcessQueue: jest.fn(async () => {}),
  updateProcessQueue: jest.fn(async () => {}),
  finalizeProcessQueue: jest.fn(async () => {}),
  getProcessTrackingDb: jest.fn(async () => ({}))
}));
jest.unstable_mockModule('../../../sqliteDatabase.mjs', () => ({
  releaseDatabase: jest.fn(async () => {}),
  getTVShowByName: jest.fn(async () => null),
  getTVShowSeasonFolders: jest.fn(async () => ({}))
}));

// Use a tmp BASE_PATH so resolveTarget can readdir something real.
const tmpRoot = await fs.mkdtemp(join(os.tmpdir(), 'caption-ctrl-'));
const moviesDir = join(tmpRoot, 'movies', 'Test Movie');
await fs.mkdir(moviesDir, { recursive: true });
await fs.writeFile(join(moviesDir, 'Test Movie.mp4'), 'fakebytes');

process.env.BASE_PATH = tmpRoot;
process.env.CAPTIONS_TMP_DIR = join(tmpRoot, 'caption-tmp');

// Pull refs to the mocked process-tracking functions so we can assert calls.
const processTracking = await import('../../../sqlite/processTracking.mjs');
const { getTVShowSeasonFolders } = await import('../../../sqliteDatabase.mjs');
const { extractAudio } = await import('../../../components/caption-generator/domain/audio-extractor.mjs');
const whisper = await import('../../../lib/whisper.mjs');

// Now import the controller (after mocks are registered).
const {
  enqueueCaptionJob,
  findInflightJob,
  getJob,
  getHealthSnapshot,
  prepareCaptionModel,
  resolveRequest,
  _resetStateForTests,
  FeatureDisabledError,
  ModelLanguageError,
  ModelUnavailableError,
  TargetExistsError,
  NoCaptionAudioError
} = await import('../../../components/caption-generator/entry-points/caption-controller.mjs');

function audioTrack(index, language, overrides = {}) {
  return {
    index,
    codec: 'ac3',
    channels: 2,
    language,
    title: null,
    isDefault: false,
    commentary: false,
    described: false,
    ...overrides
  };
}

// ---- Tests ----------------------------------------------------------------

describe('resolveRequest', () => {
  const request = { mediaType: 'tv', mediaTitle: 'Tides', language: 'en', season: '02', episode: '01' };
  const seasonDir = join(tmpRoot, 'tv', 'Tides Again', 'Season 1');
  beforeAll(async () => {
    await fs.mkdir(seasonDir, { recursive: true });
    await fs.mkdir(join(tmpRoot, 'tv', 'Tides', 'Season 1'), { recursive: true });
    await fs.writeFile(join(seasonDir, 'Tides Again - S01E01.mkv'), 'fakebytes');
  });

  it('finds an episode whose files are in another show\'s folder, and puts the caption beside them', async () => {
    getTVShowSeasonFolders.mockResolvedValueOnce({ 2: { folder: 'Tides Again', season: 1 } });
    const target = await resolveRequest(request);
    expect(target.videoPath).toBe(join(seasonDir, 'Tides Again - S01E01.mkv'));
    expect(target.srtPath).toBe(join(seasonDir, 'Tides Again - S01E01.en.auto.srt'));
    expect(target.srtPublicUrl).toContain('/tv/Tides%20Again/Season%201/');
  });

  it('a season the show does not have is still not found', async () => {
    await expect(resolveRequest(request)).rejects.toThrow('Season 2 not found');
  });
});

describe('enqueueCaptionJob', () => {
  beforeEach(() => {
    _resetStateForTests();
    queuedFn = null;
    queuedResolver = null;
    queuedRejecter = null;
    mockGetConfig.mockReset();
    mockIsLangEnabled.mockReset();
    mockGetConfig.mockResolvedValue({
      enabled: true,
      languages: ['en'],
      unsupportedLanguages: [],
      model: 'base.en',
      threads: 4
    });
    mockIsLangEnabled.mockResolvedValue(true);
    mockGetAudioTracks.mockReset();
    mockGetAudioTracks.mockResolvedValue([audioTrack(1, 'eng', { isDefault: true })]);
    extractAudio.mockClear();
  });

  it('rejects when feature is disabled', async () => {
    mockGetConfig.mockResolvedValue({ enabled: false, languages: ['en'] });
    await expect(
      enqueueCaptionJob({ mediaType: 'movie', mediaTitle: 'Test Movie', language: 'en' })
    ).rejects.toBeInstanceOf(FeatureDisabledError);
  });

  it('still enqueues when a same-lang human SRT exists (alternative track)', async () => {
    const humanPath = join(moviesDir, 'Test Movie.en.srt');
    await fs.writeFile(humanPath, 'human cues');

    const job = await enqueueCaptionJob({
      mediaType: 'movie',
      mediaTitle: 'Test Movie',
      language: 'en'
    });
    expect(job.status).toBe('queued');
    expect(job.expectedPath).toContain('Test Movie.en.auto.srt');

    await fs.unlink(humanPath);
  });

  it('rejects when an .auto.srt already exists and force=false', async () => {
    const autoPath = join(moviesDir, 'Test Movie.en.auto.srt');
    await fs.writeFile(autoPath, 'auto cues');

    await expect(
      enqueueCaptionJob({ mediaType: 'movie', mediaTitle: 'Test Movie', language: 'en' })
    ).rejects.toBeInstanceOf(TargetExistsError);

    await fs.unlink(autoPath);
  });

  it('enqueues a fresh job and returns queued state', async () => {
    const job = await enqueueCaptionJob({
      mediaType: 'movie',
      mediaTitle: 'Test Movie',
      language: 'en'
    });
    expect(job.status).toBe('queued');
    expect(job.jobId).toMatch(/^cap-\d+-/);
    expect(job.expectedPath).toContain('Test Movie.en.auto.srt');
    expect(job.queuePosition).toBe(1);
  });

  it('dedupes a second request for the same (video, lang) to the same job', async () => {
    const a = await enqueueCaptionJob({
      mediaType: 'movie',
      mediaTitle: 'Test Movie',
      language: 'en'
    });
    const b = await enqueueCaptionJob({
      mediaType: 'movie',
      mediaTitle: 'Test Movie',
      language: 'en'
    });
    expect(b.jobId).toBe(a.jobId);
  });

  it('writes the job to process_queue on enqueue', async () => {
    processTracking.createOrUpdateProcessQueue.mockClear();
    await enqueueCaptionJob({
      mediaType: 'movie',
      mediaTitle: 'Test Movie',
      language: 'en'
    });
    expect(processTracking.createOrUpdateProcessQueue).toHaveBeenCalled();
    const callArgs = processTracking.createOrUpdateProcessQueue.mock.calls[0];
    // (db, fileKey, processType, totalSteps, currentStep, status, message, subject)
    expect(callArgs[1]).toBe('movie_Test_Movie_en_caption');
    expect(callArgs[2]).toBe('caption');
    expect(callArgs[3]).toBe(5);
    expect(callArgs[5]).toBe('queued');
    expect(callArgs[6]).toBe('Waiting to start');
    // The title as written, not the key's underscored form, and the language by name.
    expect(callArgs[7]).toBe('Test Movie (English)');
  });

  it('exposes the in-flight job via findInflightJob', async () => {
    const job = await enqueueCaptionJob({
      mediaType: 'movie',
      mediaTitle: 'Test Movie',
      language: 'en'
    });
    const found = findInflightJob(join(moviesDir, 'Test Movie.mp4'), 'en');
    expect(found.jobId).toBe(job.jobId);
  });

  it('clears dedupe entry once the job succeeds, and lets a follow-up enqueue fresh', async () => {
    const first = await enqueueCaptionJob({
      mediaType: 'movie',
      mediaTitle: 'Test Movie',
      language: 'en'
    });
    // Simulate the queued task running successfully (and the file ending up on disk
    // would normally come next; we simulate that with a stub write).
    const expectedPath = first.expectedPath;
    await fs.writeFile(expectedPath, 'done');
    queuedResolver();
    // give the .then handler a chance to run
    await new Promise(r => setImmediate(r));

    const stored = getJob(first.jobId);
    expect(stored.status).toBe('succeeded');

    // Now dedupe is cleared but the file exists, so a new enqueue should hit
    // TargetExistsError, not return the old job.
    await expect(
      enqueueCaptionJob({ mediaType: 'movie', mediaTitle: 'Test Movie', language: 'en' })
    ).rejects.toBeInstanceOf(TargetExistsError);

    await fs.unlink(expectedPath);
  });

  it('refuses a file whose audio is all in other languages, without queueing anything', async () => {
    mockGetAudioTracks.mockResolvedValue([
      audioTrack(1, 'jpn', { channels: 6, isDefault: true }),
      audioTrack(2, 'fre')
    ]);
    processTracking.createOrUpdateProcessQueue.mockClear();

    await expect(
      enqueueCaptionJob({ mediaType: 'movie', mediaTitle: 'Test Movie', language: 'en' })
    ).rejects.toMatchObject({
      code: 'NO_AUDIO_FOR_LANGUAGE',
      audioLanguages: ['Japanese', 'French']
    });

    expect(queuedFn).toBeNull();
    expect(findInflightJob(join(moviesDir, 'Test Movie.mp4'), 'en')).toBeNull();
    expect(processTracking.createOrUpdateProcessQueue).not.toHaveBeenCalled();
  });

  it('transcribes the English track, not the default foreign one with more channels', async () => {
    mockGetAudioTracks.mockResolvedValue([
      audioTrack(1, 'jpn', { channels: 6, isDefault: true }),
      audioTrack(2, 'eng')
    ]);
    whisper.transcribe.mockImplementationOnce(async ({ outputBase }) => {
      await fs.writeFile(`${outputBase}.srt`, ['1', '00:00:00,000 --> 00:00:01,000', 'Hello.', ''].join('\n'));
    });

    const job = await enqueueCaptionJob({ mediaType: 'movie', mediaTitle: 'Test Movie', language: 'en' });
    await queuedFn();

    expect(extractAudio).toHaveBeenCalledTimes(1);
    expect(extractAudio.mock.calls[0][0]).toBe(join(moviesDir, 'Test Movie.mp4'));
    expect(extractAudio.mock.calls[0][2]).toBe(2);

    await fs.unlink(job.expectedPath);
  });

  it('chooses the track again when the job runs, and a refusal then is not an engine failure', async () => {
    const job = await enqueueCaptionJob({ mediaType: 'movie', mediaTitle: 'Test Movie', language: 'en' });

    // The file was replaced while the job waited in the queue.
    mockGetAudioTracks.mockResolvedValue([audioTrack(1, 'ger', { isDefault: true })]);
    await queuedFn().then(queuedResolver, queuedRejecter);
    await new Promise(r => setImmediate(r));

    expect(extractAudio).not.toHaveBeenCalled();
    const stored = getJob(job.jobId);
    expect(stored.status).toBe('failed');
    expect(stored.error).toBe('No English audio track to caption (audio: German)');

    const snapshot = await getHealthSnapshot();
    expect(snapshot.queue.lastFailureAt).toBeNull();
    expect(snapshot.status).toBe('ready');
  });

  it('still counts any other job failure against the engine', async () => {
    await enqueueCaptionJob({ mediaType: 'movie', mediaTitle: 'Test Movie', language: 'en' });
    extractAudio.mockRejectedValueOnce(new Error('ffmpeg exited with code 1'));

    await queuedFn().then(queuedResolver, queuedRejecter);
    await new Promise(r => setImmediate(r));

    const snapshot = await getHealthSnapshot();
    expect(snapshot.queue.lastFailureReason).toBe('ffmpeg exited with code 1');
    expect(snapshot.status).toBe('degraded');
  });
});

describe('the chosen caption model', () => {
  const present = { binaryPresent: true, modelPresent: true, modelDownloading: false, modelDownloadError: null };
  const missing = { ...present, modelPresent: false };
  const settings = (overrides = {}) => ({
    enabled: true,
    languages: ['en'],
    unsupportedLanguages: [],
    model: 'small.en',
    threads: 4,
    ...overrides
  });
  const request = { mediaType: 'movie', mediaTitle: 'Test Movie', language: 'en' };

  beforeEach(() => {
    _resetStateForTests();
    queuedFn = null;
    mockGetConfig.mockReset().mockResolvedValue(settings());
    mockIsLangEnabled.mockReset().mockResolvedValue(true);
    mockGetAudioTracks.mockReset().mockResolvedValue([audioTrack(1, 'eng', { isDefault: true })]);
    whisper.inspect.mockReset().mockResolvedValue(present);
    whisper.ensureModel.mockReset().mockResolvedValue('/mock/model');
  });

  it('refuses a language the model does not know, and names the model', async () => {
    mockGetConfig.mockResolvedValue(settings({ unsupportedLanguages: ['es'] }));

    const refusal = enqueueCaptionJob({ ...request, language: 'es' });
    await expect(refusal).rejects.toBeInstanceOf(ModelLanguageError);
    await expect(refusal).rejects.toThrow('"small.en" only knows English');
    expect(queuedFn).toBeNull();
  });

  it('refuses a model name that could leave the models folder, without looking for its file', async () => {
    mockGetConfig.mockResolvedValue(settings({ model: '../../etc/passwd' }));

    await expect(enqueueCaptionJob(request)).rejects.toBeInstanceOf(ModelUnavailableError);
    const snapshot = await getHealthSnapshot();
    expect(snapshot).toMatchObject({
      status: 'unavailable',
      statusReason: '"../../etc/passwd" is not a Whisper model name'
    });
    expect(whisper.inspect.mock.calls.flat()).not.toContain('../../etc/passwd');
  });

  it('reports every model with what a picker needs to show', async () => {
    whisper.inspect.mockImplementation(async (name) => (name === 'small.en' ? present : missing));

    const { status, models } = await getHealthSnapshot();

    expect(status).toBe('ready');
    expect(models.map(({ name, multilingual, installed }) => ({ name, multilingual, installed }))).toEqual([
      { name: 'base.en', multilingual: false, installed: false },
      { name: 'small.en', multilingual: false, installed: true },
      { name: 'large-v3-turbo-q5_0', multilingual: true, installed: false }
    ]);
    for (const model of models) {
      expect(model.downloadBytes).toBeGreaterThan(0);
      expect(model.memoryBytes).toBeGreaterThan(0);
      expect(model.problem).toBeNull();
    }
  });

  it('keeps a model that was set by hand in the list', async () => {
    mockGetConfig.mockResolvedValue(settings({ model: 'medium.en' }));
    const { models } = await getHealthSnapshot();
    expect(models.at(-1)).toMatchObject({ name: 'medium.en', multilingual: false, memoryBytes: null });
  });

  it('says a missing model is on its way, and then why it did not come', async () => {
    whisper.inspect.mockResolvedValue({ ...missing, modelDownloading: true });
    expect((await getHealthSnapshot()).status).toBe('preparing');

    whisper.inspect.mockResolvedValue({ ...missing, modelDownloadError: 'HTTP 503' });
    expect(await getHealthSnapshot()).toMatchObject({ status: 'unavailable', statusReason: 'HTTP 503' });
  });

  describe('prepareCaptionModel', () => {
    it('downloads the configured model when it is missing', async () => {
      whisper.inspect.mockResolvedValue(missing);
      await prepareCaptionModel();
      expect(whisper.ensureModel).toHaveBeenCalledWith('small.en');
    });

    it.each([
      ['captions are off', settings({ enabled: false }), missing],
      ['the model is there', settings(), present],
      ['it is being downloaded', settings(), { ...missing, modelDownloading: true }],
      ['whisper-cli is not installed', settings(), { ...missing, binaryPresent: false }],
      ['the name is no model name', settings({ model: 'a/b' }), missing]
    ])('downloads nothing when %s', async (_why, config, state) => {
      mockGetConfig.mockResolvedValue(config);
      whisper.inspect.mockResolvedValue(state);
      await prepareCaptionModel();
      expect(whisper.ensureModel).not.toHaveBeenCalled();
    });

    it('waits ten minutes after a failure, but tries another choice at once', async () => {
      const minute = 60_000;
      whisper.inspect.mockResolvedValue(missing);
      whisper.ensureModel.mockRejectedValue(new Error('HTTP 503'));

      await expect(prepareCaptionModel(0)).rejects.toThrow('HTTP 503');
      await prepareCaptionModel(9 * minute);
      expect(whisper.ensureModel).toHaveBeenCalledTimes(1);

      mockGetConfig.mockResolvedValue(settings({ model: 'base.en' }));
      await expect(prepareCaptionModel(9 * minute)).rejects.toThrow('HTTP 503');
      expect(whisper.ensureModel).toHaveBeenLastCalledWith('base.en');

      await expect(prepareCaptionModel(19 * minute)).rejects.toThrow('HTTP 503');
      expect(whisper.ensureModel).toHaveBeenCalledTimes(3);
    });
  });
});
