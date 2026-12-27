import { spawn } from 'child_process';
import { promises as fs, createWriteStream, existsSync } from 'fs';
import { delimiter, dirname, isAbsolute, join } from 'path';
import { pipeline } from 'stream/promises';
import { createCategoryLogger } from './logger.mjs';

const logger = createCategoryLogger('whisper');

// Defaults are PATH-resolved (no absolute path) so the same code works in
// Docker (where /usr/local/bin is on PATH), on Linux/macOS with a system
// install, and on Windows if the user has whisper-cli on PATH. Production
// containers can pin both via env (the Dockerfile does).
const WHISPER_BIN = process.env.WHISPER_BIN ||
  (process.platform === 'win32' ? 'whisper-cli.exe' : 'whisper-cli');
const WHISPER_MODELS_DIR = process.env.WHISPER_MODELS_DIR ||
  join(process.cwd(), 'whisper-models');

/**
 * Resolve the on-disk path for a given whisper.cpp model name.
 * Accepts names like "base.en", "small.en", "medium.en".
 */
export function getModelPath(modelName) {
  return join(WHISPER_MODELS_DIR, `ggml-${modelName}.bin`);
}

export function getBinaryPath() {
  return WHISPER_BIN;
}

async function fileExists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve a binary spec (absolute path OR bare name) to its on-disk location,
 * walking PATH (and PATHEXT on Windows) for bare names. Returns null if not
 * found. Used by `inspect()` for the health check; spawn() does its own PATH
 * resolution at call time.
 */
function resolveBinaryPath(bin) {
  if (isAbsolute(bin)) {
    return existsSync(bin) ? bin : null;
  }
  const dirs = (process.env.PATH || '').split(delimiter);
  const exts = process.platform === 'win32'
    ? (process.env.PATHEXT || '.EXE;.BAT;.CMD').split(';').map(e => e.toLowerCase())
    : [''];
  const lowerBin = bin.toLowerCase();
  for (const dir of dirs) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = ext && !lowerBin.endsWith(ext)
        ? join(dir, bin + ext)
        : join(dir, bin);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * Returns { binaryPresent, modelPresent, modelSizeBytes, modelDownloading,
 * modelDownloadError } for health reporting.
 * For bare-name WHISPER_BIN values, walks PATH so a system-installed binary is
 * detected without requiring an absolute path in env.
 */
export async function inspect(modelName) {
  const modelPath = getModelPath(modelName);
  const resolvedBinary = resolveBinaryPath(WHISPER_BIN);
  const modelStat = await fs.stat(modelPath).catch(() => null);

  return {
    binary: WHISPER_BIN,
    binaryResolved: resolvedBinary,
    binaryPresent: !!resolvedBinary,
    model: modelName,
    modelPath,
    modelPresent: !!modelStat,
    modelSizeBytes: modelStat ? modelStat.size : 0,
    modelDownloading: downloads.has(modelName),
    modelDownloadError: downloadErrors.get(modelName) ?? null
  };
}

// The downloads under way (model name -> promise), and why the last one of a
// model failed. A caption job and the background preparation can want the same
// model at once; both then wait for one download.
const downloads = new Map();
const downloadErrors = new Map();

/**
 * Download a whisper.cpp model from Hugging Face if it isn't already on disk.
 * Atomic: downloads to a .tmp file and renames on success.
 */
export async function ensureModel(modelName) {
  const modelPath = getModelPath(modelName);
  if (await fileExists(modelPath)) return modelPath;

  let download = downloads.get(modelName);
  if (!download) {
    download = downloadModel(modelName, modelPath)
      .then((path) => {
        downloadErrors.delete(modelName);
        return path;
      })
      .catch((err) => {
        downloadErrors.set(modelName, err.message);
        throw err;
      })
      .finally(() => downloads.delete(modelName));
    downloads.set(modelName, download);
  }
  return download;
}

async function downloadModel(modelName, modelPath) {
  await fs.mkdir(dirname(modelPath), { recursive: true });

  const tmpPath = `${modelPath}.tmp`;
  const url = `https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-${modelName}.bin`;

  logger.info(`Downloading whisper model "${modelName}" from ${url}`);

  const response = await fetch(url, { redirect: 'follow' });
  if (!response.ok || !response.body) {
    throw new Error(`Model download failed: HTTP ${response.status} for ${url}`);
  }

  const file = createWriteStream(tmpPath);
  try {
    await pipeline(response.body, file);
    await fs.rename(tmpPath, modelPath);
  } catch (err) {
    // A stream that fails while its file is still being opened creates the
    // file afterwards: removed before that, it would stay.
    if (!file.closed) await new Promise((resolve) => file.once('close', resolve));
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }

  const stat = await fs.stat(modelPath);
  logger.info(`Whisper model "${modelName}" downloaded (${stat.size} bytes)`);
  return modelPath;
}

// whisper-cli logs each completed segment as `[hh:mm:ss.xxx --> hh:mm:ss.xxx] text`.
// We use the second timestamp (segment end) divided by total duration as progress.
const SEGMENT_PATTERN = /-->\s*(\d{2}):(\d{2}):(\d{2})\.(\d{3})/g;

export function parseLatestSegmentEndSec(buffer) {
  let match;
  let last = null;
  while ((match = SEGMENT_PATTERN.exec(buffer)) !== null) {
    last = match;
  }
  if (!last) return null;
  const [, h, m, s, ms] = last;
  return Number(h) * 3600 + Number(m) * 60 + Number(s) + Number(ms) / 1000;
}

/** Run whisper-cli to its end, handing each piece of its output to `onOutput`. */
async function runWhisper(args, onOutput = () => {}) {
  logger.debug(`Running whisper-cli: ${WHISPER_BIN} ${args.join(' ')}`);

  await new Promise((resolve, reject) => {
    const child = spawn(WHISPER_BIN, args, { stdio: ['ignore', 'pipe', 'pipe'] });

    let output = '';
    const handleChunk = chunk => {
      const text = chunk.toString();
      output += text;
      logger.debug(`[whisper-cli] ${text.trim()}`);
      onOutput(text);
    };

    // whisper-cli writes everything to stdout by default; some builds also emit to stderr.
    child.stdout.on('data', handleChunk);
    child.stderr.on('data', handleChunk);

    child.on('error', err => {
      if (err.code === 'ENOENT') {
        return reject(new Error(
          `whisper-cli not found at "${WHISPER_BIN}". Install whisper.cpp ` +
          `(https://github.com/ggml-org/whisper.cpp) and either put whisper-cli on PATH ` +
          `or set the WHISPER_BIN env var to the absolute path. (When running in Docker, ` +
          `the included build handles this automatically.)`
        ));
      }
      reject(new Error(`whisper-cli failed to start: ${err.message}`));
    });
    child.on('close', (code, signal) => {
      if (signal) return reject(new Error(`whisper-cli killed by signal ${signal}`));
      if (code !== 0) return reject(new Error(`whisper-cli exited with code ${code}: ${output.slice(-500)}`));
      resolve();
    });
  });
}

/**
 * The words of one WAV from whisper-cli's full JSON, which lists tokens: a word
 * is a token that begins with a space and those after it that do not.
 */
function wordsOf(json) {
  const words = [];
  for (const { tokens } of json.transcription) {
    let isNew = true; // a segment begins a word, with or without the space
    for (const { text, t_dtw: at } of tokens) {
      if (/^\[_[A-Z]/.test(text)) continue; // [_BEG_], [_TT_150]: whisper's own marks
      if (isNew || text.startsWith(' ')) words.push({ at: at / 100, text });
      else words.at(-1).text += text;
      isNew = false;
    }
  }
  // Read as Latin-1 (see below), so each character is still a byte of UTF-8.
  return words.map(({ at, text }) => ({ at, text: Buffer.from(text, 'latin1').toString('utf8') }));
}

/**
 * Transcribe short WAV files (16 kHz mono PCM) with the time of every word.
 * All of them in one run, so the model is loaded once. whisper-cli writes a
 * .json beside each WAV; it is read and removed.
 *
 * The times come from aligning the words with the sound ("DTW"). The ones
 * whisper gives without it are a guess: after a pause, or over music, a whole
 * line can be some seconds early.
 *
 * @param {Object} opts
 * @param {string[]} opts.wavPaths
 * @param {string} opts.modelName
 * @param {string} [opts.language] - ISO 639-1 code, default "en"
 * @param {number} [opts.threads]  - CPU thread count, default 4
 * @returns {Promise<Array<Array<{ at: number, text: string }>>>} Per WAV, its
 *   words with the second each is said at
 */
export async function transcribeWords({ wavPaths, modelName, language = 'en', threads = 4 }) {
  const modelPath = await ensureModel(modelName);
  try {
    await runWhisper([
      '-m', modelPath,
      '-l', language,
      '-t', String(threads),
      // The alignment is set per model, under a name without the quantization and
      // with dots: "large-v3-turbo-q5_0" is "large.v3.turbo".
      '-dtw', modelName.replace(/-q\d.*$/, '').replaceAll('-', '.'),
      '-nfa',     // whisper.cpp cannot align with flash attention on
      '-mc', '0', // samples are separate: none is context for the next
      '-ojf',
      ...wavPaths.flatMap((wavPath) => ['-f', wavPath]),
    ]);
    // A character can be split over two tokens, which as UTF-8 would lose both
    // halves. Latin-1 keeps every byte until the tokens are put together.
    return await Promise.all(wavPaths.map(async (wavPath) =>
      wordsOf(JSON.parse(await fs.readFile(`${wavPath}.json`, 'latin1')))
    ));
  } finally {
    await Promise.all(wavPaths.map((wavPath) => fs.unlink(`${wavPath}.json`).catch(() => {})));
  }
}

/**
 * Run whisper-cli on a 16 kHz mono PCM WAV file and produce an SRT file.
 *
 * @param {Object} opts
 * @param {string} opts.wavPath        - Input WAV file (16 kHz mono PCM)
 * @param {string} opts.outputBase     - Output base path (whisper-cli appends .srt)
 * @param {string} opts.modelName      - e.g. "base.en"
 * @param {string} [opts.language]     - ISO 639-1 code, default "en"
 * @param {number} [opts.threads]      - CPU thread count, default 4
 * @param {number} [opts.audioDurationSec] - Total audio length, used to compute progress
 * @param {(pct: number) => void} [opts.onProgress] - Called with [0..1] as segments complete
 * @returns {Promise<string>} Path to the produced SRT file
 */
export async function transcribe({
  wavPath,
  outputBase,
  modelName,
  language = 'en',
  threads = 4,
  audioDurationSec,
  onProgress
}) {
  const modelPath = await ensureModel(modelName);

  const args = [
    '-m', modelPath,
    '-f', wavPath,
    '-l', language,
    '-t', String(threads),
    '-osrt',
    '-of', outputBase
  ];

  let progressBuffer = '';
  let lastReportedPct = -1;
  await runWhisper(args, (text) => {
    progressBuffer += text;
    // Cap buffer size — only the most recent chunk matters for parsing
    if (progressBuffer.length > 4096) {
      progressBuffer = progressBuffer.slice(-2048);
    }

    if (onProgress && audioDurationSec && audioDurationSec > 0) {
      const endSec = parseLatestSegmentEndSec(progressBuffer);
      if (endSec !== null) {
        const pct = Math.min(1, endSec / audioDurationSec);
        // Only report when it moves at least 1% to avoid log/state thrash
        if (pct - lastReportedPct >= 0.01) {
          lastReportedPct = pct;
          try { onProgress(pct); } catch { /* ignore */ }
        }
      }
    }
  });
  if (onProgress) try { onProgress(1); } catch { /* ignore */ }

  const srtPath = `${outputBase}.srt`;
  if (!(await fileExists(srtPath))) {
    throw new Error(`whisper-cli completed but no SRT file at ${srtPath}`);
  }
  return srtPath;
}
