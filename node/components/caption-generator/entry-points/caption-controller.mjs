import { promises as fs } from 'fs';
import { join, dirname, relative } from 'path';
import PQueue from 'p-queue';
import { createHash, randomUUID } from 'crypto';
import { createCategoryLogger } from '../../../lib/logger.mjs';
import { locateSeason } from '../../../lib/locateSeason.mjs';
import { enqueueTask, TaskType, getTaskStatus } from '../../../lib/taskManager.mjs';
import { getAutoCaptionsConfig, isLanguageEnabled } from '../data-access/caption-config.mjs';
import { resolveTarget } from '../domain/target-resolver.mjs';
import { extractAudio } from '../domain/audio-extractor.mjs';
import { selectCaptionAudioTrack, NoCaptionAudioError } from '../domain/audio-track.mjs';
import { listAutoCaptions, decideAutoCaption } from '../domain/caption-audit.mjs';
import {
  gpuBackend,
  isEnglishOnlyModel,
  isModelName,
  memoryLimitBytes,
  modelProblem,
  modelWarning,
  selectableModels
} from '../domain/caption-models.mjs';
import { postProcessSrt } from '../domain/srt-postprocess.mjs';
import { getVideoDuration, getAudioTracks } from '../../../ffmpeg/ffprobe.mjs';
import * as whisper from '../../../lib/whisper.mjs';
import {
  createOrUpdateProcessQueue,
  updateProcessQueue,
  finalizeProcessQueue,
  getProcessTrackingDb
} from '../../../sqlite/processTracking.mjs';
import { releaseDatabase } from '../../../sqliteDatabase.mjs';
import { mainCacheDir } from '../../../utils/utils.mjs';
import { getLanguageName } from '../../../utils/languageMap.mjs';

const logger = createCategoryLogger('caption-controller');

const BASE_PATH = process.env.BASE_PATH || '/var/www/html';
const PUBLIC_PREFIX = process.env.PREFIX_PATH || '';
// Align with the existing cache convention (node/cache/...) — module-relative,
// not cwd-relative, so we land in a directory the container actually owns.
export const CAPTIONS_TMP_DIR = process.env.CAPTIONS_TMP_DIR || join(mainCacheDir, 'captions');
const ORPHAN_AGE_MS = 60 * 60 * 1000; // 1 hour

// Aggregate health state — surfaced by /api/captions/health.
const health = {
  lastSuccessAt: null,
  lastFailureAt: null,
  lastFailureReason: null
};

// In-memory job registry. Lost on restart by design — the SRT file on disk is
// the durable record, so re-enqueue is cheap and self-healing.
const jobs = new Map();              // jobId -> jobState
const dedupeIndex = new Map();        // dedupeKey (videoPath:lang) -> jobId

// Cap to avoid unbounded growth. Old completed/failed jobs are pruned LRU.
const MAX_JOB_REGISTRY = 500;

export class FeatureDisabledError extends Error {
  constructor(reason) { super(reason); this.code = 'FEATURE_DISABLED'; }
}
export class LanguageNotAllowedError extends Error {
  constructor(langCode) {
    super(`Language "${langCode}" not in app_config.autoCaptions.languages`);
    this.code = 'LANGUAGE_NOT_ALLOWED';
  }
}
export class ModelLanguageError extends Error {
  constructor(modelName, langCode) {
    super(`The caption model "${modelName}" only knows English, so it can't write captions in "${langCode}"`);
    this.code = 'LANGUAGE_NOT_SUPPORTED_BY_MODEL';
  }
}
export class ModelUnavailableError extends Error {
  constructor(reason) { super(reason); this.code = 'MODEL_UNAVAILABLE'; }
}
export class TargetExistsError extends Error {
  constructor(path) {
    super(`Caption file already exists: ${path}`);
    this.code = 'TARGET_EXISTS';
    this.path = path;
  }
}

export { NoCaptionAudioError };

async function fileExists(p) {
  try { await fs.access(p); return true; } catch { return false; }
}

function dedupeKey(videoPath, langCode) {
  return `${videoPath}::${langCode}`;
}

/**
 * Build a stable identifier suitable for the process_queue.file_key column.
 * Mirrors the convention used by sprite/vtt jobs (e.g. "movie_xxx_spritesheet").
 */
function buildProcessFileKey(req, langCode) {
  const safeTitle = String(req.mediaTitle).replace(/[^a-z0-9._-]+/gi, '_');
  if (req.mediaType === 'tv') {
    const s = String(req.season).padStart(2, '0');
    const e = String(req.episode).padStart(2, '0');
    return `tv_${safeTitle}_S${s}E${e}_${langCode}_caption`;
  }
  return `movie_${safeTitle}_${langCode}_caption`;
}

/** Who a caption job is for, in words, for the admin process list: "Logan (English)". */
function buildProcessSubject(req, langCode) {
  const language = getLanguageName(langCode);
  if (req.mediaType === 'tv') {
    const pad = (value) => String(value).padStart(2, '0');
    return `${req.mediaTitle} S${pad(req.season)}E${pad(req.episode)} (${language})`;
  }
  return `${req.mediaTitle} (${language})`;
}

const CAPTION_PROCESS_TYPE = 'caption';
const CAPTION_TOTAL_STEPS = 5;

/**
 * Best-effort process_queue write. Swallows errors so SQLite hiccups can't
 * fail the actual transcription job.
 */
async function trackProcess(action, fileKey, ...args) {
  let db;
  try {
    db = await getProcessTrackingDb();
    if (action === 'create') {
      await createOrUpdateProcessQueue(db, fileKey, CAPTION_PROCESS_TYPE, CAPTION_TOTAL_STEPS, args[0], args[1], args[2], args[3]);
    } else if (action === 'update') {
      await updateProcessQueue(db, fileKey, args[0], args[1], args[2]);
    } else if (action === 'finalize') {
      await finalizeProcessQueue(db, fileKey, args[0], args[1]);
    }
  } catch (err) {
    logger.warn(`process_queue ${action} failed for ${fileKey}: ${err.message}`);
  } finally {
    if (db) await releaseDatabase(db).catch(() => {});
  }
}

/**
 * The audio track a caption in `langCode` is transcribed from.
 *
 * @throws {NoCaptionAudioError} when no track is tagged with that language
 */
async function chooseAudioTrack(videoPath, langCode) {
  return selectCaptionAudioTrack(await getAudioTracks(videoPath), langCode);
}

/**
 * Resolve the target paths for a caption request without enqueueing anything.
 * Used by the track endpoint to decide whether to serve the file or enqueue.
 */
export async function resolveRequest(req) {
  let { mediaTitle, season } = req;
  if (req.mediaType === 'tv') {
    // The files may be in another show's folder than the one asked about.
    const place = await locateSeason(decodeURIComponent(mediaTitle), season);
    mediaTitle = encodeURIComponent(place.showName);
    season = place.season;
  }
  return resolveTarget({
    basePath: BASE_PATH,
    publicPrefix: PUBLIC_PREFIX,
    mediaType: req.mediaType,
    mediaTitle,
    langCode: req.language,
    season,
    episode: req.episode
  });
}

/**
 * Returns the in-flight job for a (videoPath, lang) pair, or null.
 */
export function findInflightJob(videoPath, langCode) {
  const jobId = dedupeIndex.get(dedupeKey(videoPath, langCode));
  if (!jobId) return null;
  const state = jobs.get(jobId);
  if (!state) return null;
  if (state.status === 'queued' || state.status === 'running') return state;
  return null;
}

/**
 * Look up a job by id. Returns enriched state with live queue position.
 */
export function getJob(jobId) {
  const state = jobs.get(jobId);
  if (!state) return null;
  return enrichJobState(state);
}

function enrichJobState(state) {
  if (state.status === 'queued') {
    return { ...state, queuePosition: queuePositionFor(state.jobId) };
  }
  return { ...state };
}

function queuePositionFor(jobId) {
  // taskManager doesn't expose queue order, so we approximate from registry
  // creation time among queued jobs of this type.
  const queued = [...jobs.values()]
    .filter(j => j.status === 'queued')
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const idx = queued.findIndex(j => j.jobId === jobId);
  return idx === -1 ? null : idx + 1;
}

/**
 * Enqueue (or join an in-flight) caption generation job.
 *
 * @param {Object} req - { mediaType, mediaTitle, language, season?, episode?, force? }
 * @returns {Promise<Object>} job state
 */
export async function enqueueCaptionJob(req) {
  const config = await getAutoCaptionsConfig();
  if (!config.enabled) {
    throw new FeatureDisabledError('Auto-captions are disabled in app_config.settings');
  }

  // Before the languages: a server that cannot run the model has none.
  const problem = modelProblem(config.model);
  if (problem) {
    throw new ModelUnavailableError(problem);
  }

  const langCode = req.language;
  if (config.unsupportedLanguages.includes(langCode)) {
    throw new ModelLanguageError(config.model, langCode);
  }
  if (!(await isLanguageEnabled(langCode))) {
    throw new LanguageNotAllowedError(langCode);
  }

  const target = await resolveRequest(req);

  // Only block on an existing .auto.srt — human-authored subs in the same
  // language are allowed to coexist as alternative tracks.
  if (!req.force && await fileExists(target.srtPath)) {
    throw new TargetExistsError(target.srtPath);
  }

  // Dedupe: if there's already an in-flight job for this (video, lang), join it.
  const inflight = findInflightJob(target.videoPath, langCode);
  if (inflight) {
    return enrichJobState(inflight);
  }

  // Refuse now, not minutes later from the queue: a file with no audio in this
  // language gets no caption, and the caller should hear that from its request.
  await chooseAudioTrack(target.videoPath, langCode);

  const jobId = `cap-${Date.now()}-${randomUUID().slice(0, 8)}`;
  const taskName = `Caption: ${req.mediaType}/${req.mediaTitle}${req.season ? `/S${req.season}E${req.episode}` : ''} [${langCode}]`;
  const processFileKey = buildProcessFileKey(req, langCode);

  const state = {
    jobId,
    dedupeKey: dedupeKey(target.videoPath, langCode),
    processFileKey,
    status: 'queued',
    progressPct: null,
    expectedPath: target.srtPath,
    mediaType: req.mediaType,
    language: langCode,
    createdAt: new Date().toISOString(),
    startedAt: null,
    completedAt: null,
    error: null
  };
  jobs.set(jobId, state);
  dedupeIndex.set(state.dedupeKey, jobId);
  pruneJobsIfNeeded();

  // Surface the job in /processes immediately as 'queued'
  // The subject names the title and language; the status already says queued.
  trackProcess('create', processFileKey, 0, 'queued', 'Waiting to start', buildProcessSubject(req, langCode));

  // Fire-and-forget — caller gets queued state immediately.
  enqueueTask(TaskType.CAPTION_GENERATE, taskName, () => runJob({ jobId, target, langCode, config, processFileKey }))
    .then(() => {
      const s = jobs.get(jobId);
      if (s) {
        s.status = 'succeeded';
        s.progressPct = 1;
        s.completedAt = new Date().toISOString();
      }
      dedupeIndex.delete(state.dedupeKey);
      health.lastSuccessAt = new Date().toISOString();
      trackProcess('finalize', processFileKey, 'completed', `Wrote ${target.srtPath}`);
      logger.info(`Caption job ${jobId} completed: ${target.srtPath}`);
    })
    .catch(err => {
      const s = jobs.get(jobId);
      if (s) {
        s.status = 'failed';
        s.error = err.message;
        s.completedAt = new Date().toISOString();
      }
      dedupeIndex.delete(state.dedupeKey);
      // A file with nothing to caption is not the caption engine failing.
      if (!(err instanceof NoCaptionAudioError)) {
        health.lastFailureAt = new Date().toISOString();
        health.lastFailureReason = err.message;
      }
      trackProcess('finalize', processFileKey, 'error', err.message);
      logger.error(`Caption job ${jobId} failed: ${err.message}`);
    });

  return enrichJobState(state);
}

function pruneJobsIfNeeded() {
  if (jobs.size <= MAX_JOB_REGISTRY) return;
  // Drop oldest completed/failed jobs first
  const terminal = [...jobs.values()]
    .filter(j => j.status === 'succeeded' || j.status === 'failed')
    .sort((a, b) => (a.completedAt || '').localeCompare(b.completedAt || ''));
  const toDrop = jobs.size - MAX_JOB_REGISTRY;
  for (let i = 0; i < toDrop && i < terminal.length; i++) {
    jobs.delete(terminal[i].jobId);
  }
}

/**
 * The actual pipeline. Runs inside the taskManager queue.
 */
async function runJob({ jobId, target, langCode, config, processFileKey }) {
  const state = jobs.get(jobId);
  if (state) {
    state.status = 'running';
    state.startedAt = new Date().toISOString();
  }

  const wavHash = createHash('sha1').update(target.videoPath).digest('hex').slice(0, 16);
  const wavPath = join(CAPTIONS_TMP_DIR, `${wavHash}.wav`);
  const whisperOutBase = join(CAPTIONS_TMP_DIR, `${wavHash}`);
  const whisperOutSrt = `${whisperOutBase}.srt`;

  await fs.mkdir(CAPTIONS_TMP_DIR, { recursive: true });

  try {
    // Chosen again here, from the file as it is now: the job may have waited
    // in the queue behind others, and the file can be replaced in that time.
    const track = await chooseAudioTrack(target.videoPath, langCode);
    logger.info(`[${jobId}] extracting audio: ${target.videoPath} (stream ${track.index}, tagged ${track.language})`);
    await trackProcess('update', processFileKey, 1, 'in-progress', 'Extracting audio');
    await extractAudio(target.videoPath, wavPath, track.index);

    await trackProcess('update', processFileKey, 2, 'in-progress', 'Probing audio duration');
    let audioDurationSec;
    try {
      audioDurationSec = await getVideoDuration(target.videoPath);
    } catch (err) {
      logger.warn(`[${jobId}] could not probe duration (progress will be unavailable): ${err.message}`);
    }

    logger.info(`[${jobId}] running whisper: model=${config.model} lang=${langCode} duration=${audioDurationSec || '?'}s`);
    // "base.en" is a Whisper model name, not a language; say so.
    await trackProcess('update', processFileKey, 3, 'in-progress', `Transcribing (Whisper ${config.model})`);

    // Throttle process_queue writes during transcription — whisper progress updates
    // can fire many times per second; we only need a coarse view in /processes.
    let lastTrackedPct = 0;
    await whisper.transcribe({
      wavPath,
      outputBase: whisperOutBase,
      modelName: config.model,
      language: langCode,
      threads: config.threads,
      audioDurationSec,
      onProgress: pct => {
        if (state) state.progressPct = pct;
        if (pct - lastTrackedPct >= 0.1) {
          lastTrackedPct = pct;
          trackProcess('update', processFileKey, 3, 'in-progress', `Transcribing (${Math.round(pct * 100)}%)`);
        }
      }
    });

    await trackProcess('update', processFileKey, 4, 'in-progress', 'Post-processing SRT');
    const rawSrt = await fs.readFile(whisperOutSrt, 'utf8');
    const cleaned = postProcessSrt(rawSrt);

    // Atomic write into the media folder
    await trackProcess('update', processFileKey, 5, 'in-progress', 'Writing SRT to disk');
    await fs.mkdir(dirname(target.srtPath), { recursive: true });
    const tmpFinal = `${target.srtPath}.tmp`;
    await fs.writeFile(tmpFinal, cleaned, 'utf8');
    await fs.rename(tmpFinal, target.srtPath);

    logger.info(`[${jobId}] wrote ${target.srtPath}`);
  } finally {
    await fs.unlink(wavPath).catch(() => {});
    await fs.unlink(whisperOutSrt).catch(() => {});
  }
}

export class CaptionAuditInputError extends Error {
  constructor(message) { super(message); this.code = 'INVALID_AUDIT_REQUEST'; }
}

const PROCESS_STARTED_AT = new Date();
const AUDIT_PROBE_CONCURRENCY = 4;

/**
 * `madeBefore` as a Date. "start" is when this process started: right after
 * the deploy that brought track selection, every caption older than that was
 * made by the code before it.
 */
function parseMadeBefore(madeBefore) {
  if (madeBefore == null) return null;
  if (madeBefore === 'start') return PROCESS_STARTED_AT;
  const parsed = new Date(madeBefore);
  if (typeof madeBefore !== 'string' || Number.isNaN(parsed.getTime())) {
    throw new CaptionAuditInputError('madeBefore must be an ISO date-time or "start"');
  }
  return parsed;
}

function describeTracks(tracks) {
  return tracks.map((track) => ({
    stream: track.index,
    language: track.language,
    channels: track.channels,
    default: track.isDefault,
    ...(track.title ? { title: track.title } : {}),
  }));
}

/**
 * Look at every auto-caption on disk and report, or with `apply` fix, the ones
 * that are wrong (domain/caption-audit.mjs says which and why):
 * - its video is gone, or has no audio in the caption's language: removed;
 * - it was made from the wrong track of a video that has the right one: made
 *   again, in place, through the ordinary job queue.
 *
 * Without `apply` nothing is touched. With it, `madeBefore` is required: only
 * a caption written before that moment can have come from the wrong track, and
 * without the line a caption this very audit had made again would be judged
 * wrong for ever.
 *
 * @param {Object} [options]
 * @param {boolean} [options.apply=false]
 * @param {string|null} [options.madeBefore] - ISO date-time, or "start"
 * @returns {Promise<Object>} { applied, madeBefore, scanned, counts, items } where
 *   items lists every caption that is not kept as it is
 */
export async function auditAutoCaptions({ apply = false, madeBefore = null } = {}) {
  const cutoff = parseMadeBefore(madeBefore);
  if (apply && !cutoff) {
    throw new CaptionAuditInputError('apply needs madeBefore: an ISO date-time, or "start"');
  }

  const captions = await listAutoCaptions(BASE_PATH);
  const probes = new PQueue({ concurrency: AUDIT_PROBE_CONCURRENCY });

  const judged = await Promise.all(captions.map((caption) => probes.add(async () => {
    const item = {
      path: relative(BASE_PATH, caption.srtPath),
      mediaType: caption.mediaType,
      mediaTitle: caption.mediaTitle,
      language: caption.language,
    };
    try {
      const writtenAt = (await fs.stat(caption.srtPath)).mtime;
      const tracks = caption.videoFile
        ? await getAudioTracks(join(caption.videoDir, caption.videoFile))
        : null;
      const decision = decideAutoCaption({
        hasVideo: Boolean(caption.videoFile),
        tracks,
        language: caption.language,
        writtenAt,
        madeBefore: cutoff,
      });
      Object.assign(item, decision, { writtenAt: writtenAt.toISOString() });
      if (tracks) item.audio = describeTracks(tracks);

      // A caption can only be made again where a caption request for its title
      // would write it. In a folder with several releases that is one file's
      // caption; another's cannot be made again, only removed.
      if (decision.action === 'regenerate') {
        const request = {
          mediaType: caption.mediaType,
          // resolveTarget decodes the title, so it is given encoded.
          mediaTitle: encodeURIComponent(caption.mediaTitle),
          language: caption.language,
          season: caption.season,
          episode: caption.episode,
        };
        const target = await resolveRequest(request).catch(() => null);
        if (target?.srtPath === caption.srtPath) {
          item.request = request;
        } else {
          item.action = 'remove';
          item.note = 'made for a video that captions are not made for now';
        }
      }
    } catch (err) {
      Object.assign(item, { verdict: 'unreadable', action: 'keep', error: err.message });
    }
    return { caption, item };
  })));

  if (apply) {
    for (const { caption, item } of judged) {
      try {
        if (item.action === 'remove') {
          await fs.unlink(caption.srtPath);
          item.result = 'removed';
          logger.info(`Caption audit removed ${caption.srtPath} (${item.verdict})`);
        } else if (item.action === 'regenerate') {
          const job = await enqueueCaptionJob({ ...item.request, force: true });
          item.result = 'queued';
          item.jobId = job.jobId;
          logger.info(`Caption audit queued ${caption.srtPath} again as ${job.jobId} (${item.verdict})`);
        }
      } catch (err) {
        item.result = 'failed';
        item.error = err.message;
        logger.error(`Caption audit could not ${item.action} ${caption.srtPath}: ${err.message}`);
      }
    }
  }

  const counts = {};
  for (const { item } of judged) counts[item.verdict] = (counts[item.verdict] || 0) + 1;

  return {
    applied: apply,
    madeBefore: cutoff ? cutoff.toISOString() : null,
    scanned: judged.length,
    counts,
    items: judged
      .map(({ item }) => item)
      .filter((item) => item.action !== 'keep' || item.verdict === 'unreadable')
      .map(({ request, ...rest }) => rest),
  };
}

/** Test-only: clear all in-memory state. */
export function _resetStateForTests() {
  jobs.clear();
  dedupeIndex.clear();
  health.lastSuccessAt = null;
  health.lastFailureAt = null;
  health.lastFailureReason = null;
  modelRetryAt = { model: null, at: 0 };
}

/**
 * One-time sweep on startup: remove stale temp files left behind by interrupted
 * jobs. Files older than ORPHAN_AGE_MS in CAPTIONS_TMP_DIR are deleted.
 */
export async function sweepOrphanTempFiles() {
  try {
    await fs.mkdir(CAPTIONS_TMP_DIR, { recursive: true });
    const entries = await fs.readdir(CAPTIONS_TMP_DIR);
    const cutoff = Date.now() - ORPHAN_AGE_MS;
    let removed = 0;
    for (const name of entries) {
      const p = join(CAPTIONS_TMP_DIR, name);
      try {
        const st = await fs.stat(p);
        if (st.mtimeMs < cutoff) {
          await fs.unlink(p);
          removed++;
        }
      } catch { /* ignore */ }
    }
    if (removed > 0) {
      logger.info(`Swept ${removed} orphan caption temp files from ${CAPTIONS_TMP_DIR}`);
    }
  } catch (err) {
    logger.warn(`Orphan sweep failed (non-fatal): ${err.message}`);
  }
}

/** How long after a failed download the configured model is tried again. */
const MODEL_RETRY_MS = 10 * 60 * 1000;
let modelRetryAt = { model: null, at: 0 };

/**
 * Download the configured model before anyone asks for a caption, so a model
 * the admin just chose, or one lost with the old container, does not make the
 * first viewer wait. Runs every minute; does nothing while captions are off,
 * the model is there, or this server cannot run it.
 */
export async function prepareCaptionModel(now = Date.now()) {
  const config = await getAutoCaptionsConfig();
  if (!config.enabled || modelProblem(config.model)) return;
  if (modelRetryAt.model === config.model && now < modelRetryAt.at) return;

  const { binaryPresent, modelPresent, modelDownloading } = await whisper.inspect(config.model);
  if (!binaryPresent || modelPresent || modelDownloading) return;

  try {
    await whisper.ensureModel(config.model);
  } catch (err) {
    modelRetryAt = { model: config.model, at: now + MODEL_RETRY_MS };
    throw err;
  }
}

/** What the settings page shows of each model it can offer on this server. */
async function describeModels(configuredModel) {
  return Promise.all(selectableModels(configuredModel).map(async ({ slowWithoutGpu, ...model }) => {
    const { modelPresent, modelDownloading } = await whisper.inspect(model.name);
    return {
      ...model,
      multilingual: !isEnglishOnlyModel(model.name),
      installed: modelPresent,
      downloading: modelDownloading,
      problem: modelProblem(model.name),
      warning: modelWarning({ slowWithoutGpu })
    };
  }));
}

/**
 * The state of the caption engine, and in words why it is not ready:
 * - disabled: captions are off, or the settings could not be read
 * - unavailable: this server cannot make captions as configured
 * - preparing: the model is not on disk yet, and is downloaded without asking
 * - degraded: the last job failed
 * - ready
 */
function describeStatus(config, engine) {
  if (!config) return { status: 'disabled', statusReason: 'The caption settings could not be read' };
  if (!config.enabled) return { status: 'disabled', statusReason: null };

  const problem = modelProblem(config.model);
  if (problem) return { status: 'unavailable', statusReason: problem };
  if (!engine.binaryPresent) return { status: 'unavailable', statusReason: 'whisper-cli is not installed' };
  if (!engine.modelPresent) {
    if (engine.modelDownloadError && !engine.modelDownloading) {
      return { status: 'unavailable', statusReason: engine.modelDownloadError };
    }
    return { status: 'preparing', statusReason: 'The model is being downloaded' };
  }
  if (health.lastFailureAt && (!health.lastSuccessAt || health.lastFailureAt > health.lastSuccessAt)) {
    return { status: 'degraded', statusReason: health.lastFailureReason };
  }
  return { status: 'ready', statusReason: null };
}

/**
 * Build the health response payload for GET /api/captions/health.
 */
export async function getHealthSnapshot() {
  const config = await getAutoCaptionsConfig().catch(err => {
    logger.error(`Failed to read autoCaptions config: ${err.message}`);
    return null;
  });

  // A name that is no model name must not be made into a path.
  const engine = config && isModelName(config.model)
    ? await whisper.inspect(config.model)
    : { binary: whisper.getBinaryPath(), binaryPresent: false, model: config?.model ?? null, modelPath: null, modelPresent: false, modelSizeBytes: 0 };
  // Reported by the Dockerfile at build time. "none" for CPU builds; "vulkan"
  // / "cuda" for GPU builds. Always present as a string so the frontend can
  // display it without conditional logic.
  engine.gpuBackend = gpuBackend();
  engine.memoryLimitBytes = memoryLimitBytes();

  const taskStatus = getTaskStatus();
  const queued = taskStatus.queueSizes[TaskType.CAPTION_GENERATE] || 0;
  const active = taskStatus.activeTasks.filter(t => t.type === TaskType.CAPTION_GENERATE).length;

  const activeJobs = [...jobs.values()]
    .filter(j => j.status === 'running' || j.status === 'queued')
    .slice(0, 20)
    .map(j => ({
      jobId: j.jobId,
      dedupeKey: j.dedupeKey,
      status: j.status,
      progressPct: j.progressPct
    }));

  return {
    ...describeStatus(config, engine),
    enabled: !!(config && config.enabled),
    engine,
    models: await describeModels(config?.model),
    languages: config ? config.languages : [],
    unsupportedLanguages: config ? config.unsupportedLanguages : [],
    queue: {
      active,
      queued,
      activeJobs,
      lastSuccessAt: health.lastSuccessAt,
      lastFailureAt: health.lastFailureAt,
      lastFailureReason: health.lastFailureReason
    },
    timestamp: new Date().toISOString()
  };
}
