import { promises as fs } from 'fs';
import { randomUUID } from 'crypto';
import { basename, dirname, join } from 'path';
import { createCategoryLogger } from '../../../lib/logger.mjs';
import { enqueueTask, TaskType } from '../../../lib/taskManager.mjs';
import { inspect, transcribeWords } from '../../../lib/whisper.mjs';
import { getAudioTracks, getVideoDuration } from '../../../ffmpeg/ffprobe.mjs';
import { getMediaTableGeneration } from '../../../sqliteDatabase.mjs';
import {
  deleteCheck,
  getCheckingSince,
  listChecks,
  saveCheck,
  setCheckingSince,
} from '../../../sqlite/captionChecks.mjs';
import { listCaptionsSince } from '../../../sqlite/libraryCaptions.mjs';
import { ordinaryTracks, taggedLanguage, tracksInLanguage } from '../../../utils/audioTracks.mjs';
import { getLanguageName } from '../../../utils/languageMap.mjs';
import { isVideoFile } from '../../../utils/mediaResolution.mjs';
import { stripVideoExtension } from '../../../utils/utils.mjs';
import { CAPTIONS_TMP_DIR, getAutoCaptionsConfig } from '../../caption-generator/index.mjs';
import { extractAudio } from '../../caption-generator/domain/audio-extractor.mjs';
import { modelProblem, splitLanguagesForModel, WORD_TIMES_MEMORY_BYTES } from '../../caption-generator/domain/caption-models.mjs';
import { parseSubtitleFilename } from '../../media-scanner/domain/subtitle-filename.mjs';
import { getCaptionCheckConfig } from '../data-access/check-config.mjs';
import { decodeCaption, parseCues } from '../domain/caption-text.mjs';
import { planExtraSamples, planSamples, SAMPLE_SECONDS } from '../domain/sample-plan.mjs';
import { indexCaption, locateSample, MIN_WORDS_HEARD } from '../domain/speech-match.mjs';
import { comparePartsByTiming } from '../domain/timing-match.mjs';
import { judge, MIN_POINTS, TOLERANCE, wouldReject } from '../domain/verdict.mjs';

const logger = createCategoryLogger('caption-check');

const BASE_PATH = process.env.BASE_PATH || '/var/www/html';

/** A caption is left alone this long after it was written: whoever fetched it may still be re-timing it. */
const SETTLE_MS = 10 * 60 * 1000;
/** How often a caption whose check broke down is tried. */
const MAX_ATTEMPTS = 3;
/** A sample's surroundings, in seconds, in which a caption that is out by a little would still have a cue. */
const NEARBY = 20;
/** Written without spaces between the words, so what is heard cannot be looked up word by word. */
const WITHOUT_SPACES = new Set(['ja', 'th', 'zh']);
/** What another track may contradict: these say that lines were not heard, or that others were. */
const DEPENDS_ON_TRACK = new Set(['other-text', 'incomplete']);
/** One second of the sound that is extracted: 16,000 samples of two bytes. */
const SECOND_OF_SOUND = 32000;

const unchecked = (summary) => ({ verdict: 'unchecked', summary, points: null });

async function readCues(path) {
  return parseCues(decodeCaption(await fs.readFile(path)));
}

/** Listen to the film at `starts` and find what is said in each of the captions. */
async function hear({ videoPath, track, language, starts, engine }) {
  const run = randomUUID().slice(0, 8);
  const wavPaths = starts.map((_, i) => join(CAPTIONS_TMP_DIR, `check-${run}-${i}.wav`));
  await fs.mkdir(CAPTIONS_TMP_DIR, { recursive: true });
  try {
    // One after the other: each is a jump to another place on the same disk.
    const withSound = [];
    for (const [i, start] of starts.entries()) {
      await extractAudio(videoPath, wavPaths[i], track.index, { start, length: SAMPLE_SECONDS });
      // Some tracks end before the picture does, and whisper-cli fails on an empty file.
      if ((await fs.stat(wavPaths[i])).size > SECOND_OF_SOUND) withSound.push(wavPaths[i]);
    }
    const heard = withSound.length === 0
      ? []
      : await transcribeWords({ wavPaths: withSound, modelName: engine.model, language, threads: engine.threads });
    return starts.map((start, i) => ({
      start,
      words: (heard[withSound.indexOf(wavPaths[i])] ?? []).map(({ at, text }) => ({ at: start + at, text })),
    }));
  } finally {
    await Promise.all(wavPaths.map((wavPath) => fs.unlink(wavPath).catch(() => {})));
  }
}

/** Compare a caption with what is said in the film. */
async function checkBySound({ cues, video, track, language, engine }) {
  const runs = indexCaption(cues);
  const points = [];
  const starts = [];
  const listen = async (round) => {
    if (round.length === 0) return;
    starts.push(...round);
    for (const { start, words } of await hear({ videoPath: video.path, track, language, starts: round, engine })) {
      const { wordsHeard, offset } = locateSample(words, runs);
      points.push({
        at: start + SAMPLE_SECONDS / 2,
        usable: wordsHeard >= MIN_WORDS_HEARD,
        offset,
        empty: !cues.some((cue) => cue.end > start - NEARBY && cue.start < start + SAMPLE_SECONDS + NEARBY),
      });
    }
  };
  const usable = () => points.filter((point) => point.usable);

  const [first, second] = planSamples(video.duration);
  await listen(first);
  // Everything heard so far is where the caption has it: no need to go on.
  const isPlain = usable().length >= MIN_POINTS && usable().every(({ offset }) => offset !== null && Math.abs(offset) < TOLERANCE);
  if (!isPlain) await listen(second);
  if (usable().length < 2 * MIN_POINTS && !isPlain) await listen(planExtraSamples(cues, video.duration, starts));

  points.sort((a, b) => a.at - b.at);
  return { ...judge({ points, lastCueEnd: cues.at(-1).end, duration: video.duration }), points };
}

/** The video a caption file is for: the one it is named after. */
async function videoOf(captionPath) {
  const dir = dirname(captionPath);
  const files = await fs.readdir(dir);
  const file = files
    .filter((name) => isVideoFile(name) && basename(captionPath).startsWith(`${stripVideoExtension(name)}.`))
    .sort((a, b) => b.length - a.length)[0];
  if (!file) return null;
  const path = join(dir, file);
  const [tracks, duration] = await Promise.all([getAudioTracks(path), getVideoDuration(path)]);
  return { path, dir, files, tracks, duration };
}

/**
 * The tracks a caption in `language` can be compared with: none when the film
 * does not speak it or it cannot be looked up in what is heard.
 */
function audibleTracks(video, language, engine) {
  if (WITHOUT_SPACES.has(language)) return [];
  if (splitLanguagesForModel(engine.model, [language]).languages.length === 0) return [];
  return tracksInLanguage(video.tracks, language);
}

/**
 * Whether the film was made in `language`. A dub says the same thing in other
 * words than the captions do, so against a dub, words that do not match prove
 * nothing.
 */
function isOriginalLanguage(video, language, originalLanguage) {
  if (originalLanguage) return originalLanguage === language;
  const spoken = new Set(ordinaryTracks(video.tracks).map(taggedLanguage));
  return spoken.size === 1 && spoken.has(language);
}

/**
 * Compare a caption with the film's tracks in its language: with the first, and
 * with the others only when that one finds fault with the words. A track that
 * describes the picture, or a commentary, is not always marked as one, and what
 * its narrator says is in no caption.
 */
async function checkByTracks({ cues, video, tracks, language, engine }) {
  let doubted = null;
  for (const track of tracks) {
    const found = await checkBySound({ cues, video, track, language, engine });
    if (DEPENDS_ON_TRACK.has(found.verdict)) {
      // Lines found on one track are this film's, whatever the other did not have.
      if (!doubted || doubted.verdict === 'other-text') doubted = found;
    } else if (!doubted || found.verdict !== 'too-little') {
      return found;
    }
  }
  return doubted;
}

async function checkAgainstSound({ caption, cues, video, tracks, engine }) {
  const found = await checkByTracks({ cues, video, tracks, language: caption.language, engine });
  if (found.verdict === 'other-text' && !isOriginalLanguage(video, caption.language, caption.originalLanguage)) {
    return unchecked(
      `Its lines are not what is said in ${getLanguageName(caption.language)}, but that is a dub: they may be a translation of the original`
    );
  }
  return found;
}

/**
 * Another caption of the same video that is known to fit it, in a language the
 * film speaks. One not checked before is checked now, and goes on record.
 */
async function findReference({ caption, video, engine, checks }) {
  for (const file of video.files) {
    if (!file.startsWith(`${stripVideoExtension(basename(video.path))}.`)) continue;
    const name = parseSubtitleFilename(file);
    if (!name || name.isAutoGenerated || name.langCode === caption.language) continue;
    const tracks = audibleTracks(video, name.langCode, engine);
    if (tracks.length === 0) continue;

    const other = { ...caption, path: join(dirname(caption.path), file).replaceAll('\\', '/'), language: name.langCode };
    const known = checks.get(other.path);
    const modified = (await fs.stat(join(video.dir, file))).mtime.toISOString();
    const cues = await readCues(join(video.dir, file));
    if (cues.length === 0) continue;
    const check =
      known?.modified === modified && known.verdict !== 'failed'
        ? known
        : await record({ ...other, modified }, await checkAgainstSound({ caption: other, cues, video, tracks, engine }), checks);
    if (check.verdict === 'fits') return { cues, language: name.langCode };
  }
  return null;
}

/** What is to be said about one caption file. */
async function checkCaption({ caption, engine, checks }) {
  const path = join(BASE_PATH, caption.path);
  const cues = await readCues(path);
  if (cues.length === 0) return { verdict: 'incomplete', summary: 'There are no captions in the file', points: null };

  const video = await videoOf(path);
  if (!video) return unchecked('There is no video with its name');

  const tracks = audibleTracks(video, caption.language, engine);
  if (tracks.length > 0) return checkAgainstSound({ caption, cues, video, tracks, engine });

  const reference = await findReference({ caption, video, engine, checks });
  if (!reference) return unchecked('The film has no caption that is known to fit, to compare it with');

  const points = await comparePartsByTiming(cues, reference.cues);
  return { ...judge({ points, lastCueEnd: cues.at(-1).end, duration: video.duration }), points };
}

async function record(caption, { verdict, summary, points }, checks) {
  const before = checks.get(caption.path);
  const check = {
    path: caption.path,
    mediaType: caption.mediaType,
    title: caption.title,
    season: caption.season,
    episode: caption.episode,
    language: caption.language,
    modified: caption.modified,
    verdict,
    summary,
    points,
    attempts: before?.modified === caption.modified ? before.attempts + 1 : 1,
    checkedAt: new Date().toISOString(),
  };
  await saveCheck(check);
  checks.set(check.path, check);
  // Others of this video had nothing to be compared with until now.
  if (verdict === 'fits') {
    const { title, season, episode } = check;
    for (const other of [...checks.values()]) {
      if (other.verdict !== 'unchecked' || other.title !== title || other.season !== season || other.episode !== episode) continue;
      await deleteCheck(other.path);
      checks.delete(other.path);
    }
  }
  logger.info(`${check.path}: ${verdict}${wouldReject(verdict) ? ' (would reject)' : ''}. ${summary}`);
  return check;
}

/** Drop what is on record for a caption that is gone. A folder that cannot be read says nothing about its files. */
async function forgetIfGone(path, checks) {
  const file = join(BASE_PATH, path);
  const files = await fs.readdir(dirname(file)).catch(() => null);
  if (!files || files.includes(basename(file))) return;
  await deleteCheck(path);
  checks.delete(path);
}

/** Why no caption can be checked on this server at the moment, or null. */
async function engineProblem(model) {
  const problem = modelProblem(model, WORD_TIMES_MEMORY_BYTES);
  if (problem) return problem;
  return (await inspect(model)).binaryPresent ? null : 'whisper-cli is not installed';
}

let passRunning = false;
const state = { problem: null, waiting: 0, libraryAt: null };

const libraryGeneration = () => `${getMediaTableGeneration('movies')}:${getMediaTableGeneration('tv_shows')}`;

/**
 * Check the captions that came into the library since the check was turned on,
 * and write down what is found. Nothing is done to a caption, whatever is found.
 *
 * Runs on a schedule; a pass still busy when the next is due goes on alone. Each
 * caption is a task of its own in the queue the caption jobs use, so somebody
 * waiting for a caption waits for one check at most.
 */
export async function checkNewCaptions(now = Date.now()) {
  if (passRunning) return;
  passRunning = true;
  try {
    const { enabled } = await getCaptionCheckConfig();
    let since = await getCheckingSince();
    if (!enabled) {
      // Turned on again, it starts from then: not with all that came meanwhile.
      if (since) await setCheckingSince(null);
      Object.assign(state, { problem: null, waiting: 0, libraryAt: null });
      return;
    }
    if (!since) {
      since = new Date(now).toISOString();
      await setCheckingSince(since);
      logger.info(`Checking the captions that arrive from ${since} on`);
    }

    const libraryAt = libraryGeneration();
    if (state.libraryAt === libraryAt && state.waiting === 0) return;

    const checks = new Map((await listChecks()).map((check) => [check.path, check]));
    const captions = await listCaptionsSince(since);
    // One that fitted is only counted; whether its file is still there is no matter.
    for (const { path, verdict } of [...checks.values()]) if (verdict !== 'fits') await forgetIfGone(path, checks);

    const isDue = ({ path, modified }) => {
      const check = checks.get(path);
      if (check?.modified !== modified) return true;
      return check.verdict === 'failed' && check.attempts < MAX_ATTEMPTS;
    };
    const waiting = captions.filter(isDue);
    const settled = waiting.filter(({ modified }) => Date.parse(modified) <= now - SETTLE_MS);
    Object.assign(state, { waiting: waiting.length, libraryAt });
    if (settled.length === 0) return;

    const { model, threads } = await getAutoCaptionsConfig();
    state.problem = await engineProblem(model);
    if (state.problem) return;

    for (const caption of settled) {
      if (!isDue(caption)) continue; // checked meanwhile, as the reference of another
      if (!(await getCaptionCheckConfig()).enabled) break;
      await enqueueTask(TaskType.CAPTION_GENERATE, `Caption check: ${caption.path}`, async () => {
        try {
          await record(caption, await checkCaption({ caption, engine: { model, threads }, checks }), checks);
        } catch (error) {
          logger.warn(`Could not check ${caption.path}: ${error.message}`);
          await record(caption, { verdict: 'failed', summary: error.message, points: null }, checks);
        }
      });
      // Counted again: a check can fail and stay due, or make another caption due.
      state.waiting = captions.filter(isDue).length;
    }
  } finally {
    passRunning = false;
  }
}

/** What an admin is shown: how the check stands, and every caption it has something to say about. */
export async function getCaptionCheckReport() {
  const [{ enabled }, since, checks] = await Promise.all([getCaptionCheckConfig(), getCheckingSince(), listChecks()]);
  const counts = { fits: 0, wouldReject: 0, unchecked: 0 };
  const items = [];
  for (const { points: _points, attempts: _attempts, modified: _modified, ...check } of checks) {
    const reject = wouldReject(check.verdict);
    if (reject) counts.wouldReject++;
    else if (check.verdict === 'fits') counts.fits++;
    else counts.unchecked++;
    if (check.verdict !== 'fits') items.push({ ...check, languageName: getLanguageName(check.language), wouldReject: reject });
  }
  return { enabled, since, problem: state.problem, waiting: state.waiting, counts, items };
}

/** Test-only: forget the last pass. */
export function _resetStateForTests() {
  passRunning = false;
  Object.assign(state, { problem: null, waiting: 0, libraryAt: null });
}
