import { totalmem } from 'os';

// Memory in the units container limits are written in: "448m" is 448 of these.
const MB = 1024 * 1024;

/**
 * The Whisper models an admin can choose from, smallest first. The frontend
 * shows what /api/captions/health reports, so a model added here needs no
 * change there.
 *
 * `name` is whisper.cpp's: the file is ggml-<name>.bin. `downloadBytes` is
 * that file's exact size. `memoryBytes` is the most memory whisper-cli held
 * while transcribing on the CPU (whisper.cpp 1.9.6). On four threads of a fast
 * desktop CPU, 77 s of speech took base.en 6 s, small.en 19 s and
 * large-v3-turbo-q5_0 75 s, hence `slowWithoutGpu`.
 */
export const CAPTION_MODELS = Object.freeze([
  Object.freeze({
    name: 'base.en',
    label: 'Base',
    note: 'The fastest, with the most misheard words.',
    downloadBytes: 147_964_211,
    memoryBytes: 370 * MB,
    slowWithoutGpu: false,
  }),
  Object.freeze({
    name: 'small.en',
    label: 'Small',
    note: 'Slower than Base and much more accurate.',
    downloadBytes: 487_614_201,
    memoryBytes: 832 * MB,
    slowWithoutGpu: false,
  }),
  Object.freeze({
    name: 'large-v3-turbo-q5_0',
    label: 'Large v3 Turbo',
    note: 'Accurate and knows other languages. Can repeat a line, or add one nobody said, where there is no speech.',
    downloadBytes: 574_041_195,
    memoryBytes: 906 * MB,
    slowWithoutGpu: true,
  }),
]);

// A model's name becomes part of a file path and of a download URL.
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function isModelName(name) {
  return typeof name === 'string' && MODEL_NAME.test(name);
}

/**
 * Whether a model knows only English: whisper.cpp marks those with ".en"
 * ("base.en", "small.en-q5_1"). Given another language they do not fail, they
 * write English-sounding nonsense.
 */
export function isEnglishOnlyModel(name) {
  return /\.en(-|$)/.test(String(name));
}

/**
 * The configured languages, split into those the model can write captions in
 * and those it cannot.
 */
export function splitLanguagesForModel(modelName, languages) {
  const configured = Array.isArray(languages) ? languages : [];
  if (!isEnglishOnlyModel(modelName)) return { languages: configured, unsupportedLanguages: [] };
  return {
    languages: configured.filter((language) => language === 'en'),
    unsupportedLanguages: configured.filter((language) => language !== 'en'),
  };
}

/** The GPU backend this image's whisper-cli was built with: "none", "vulkan" or "cuda". */
export function gpuBackend() {
  return process.env.WHISPER_GPU_BACKEND || 'none';
}

/** The memory this process may use: its container's limit, or the machine's memory. */
export function memoryLimitBytes() {
  // 0 where there is no limit, and an enormous number under some cgroup setups.
  const limit = process.constrainedMemory();
  return limit > 0 ? Math.min(limit, totalmem()) : totalmem();
}

/**
 * How much more memory a model takes to give the time of every word
 * (transcribeWords): measured, 85 MB for base.en and up to 270 MB for the others.
 */
export const WORD_TIMES_MEMORY_BYTES = 300 * MB;

const megabytes = (bytes) => `${Math.round(bytes / MB)} MB`;

/**
 * Why this server cannot run a model, or null when nothing speaks against it.
 *
 * Only a model that needs more than the whole memory limit is refused: started
 * anyway, it would have the kernel kill something in this container, which may
 * be the API. With a GPU the model lives in the card's memory, whose size
 * whisper-cli does not say, so nothing is refused there.
 *
 * @param {string} modelName
 * @param {number} [extraBytes] - What the job at hand needs on top
 */
export function modelProblem(modelName, extraBytes = 0) {
  if (!isModelName(modelName)) return `"${modelName}" is not a Whisper model name`;

  const needs = CAPTION_MODELS.find((model) => model.name === modelName)?.memoryBytes + extraBytes;
  const limit = memoryLimitBytes();
  if (gpuBackend() === 'none' && needs > limit) {
    return `Needs about ${megabytes(needs)} of memory; this server allows ${megabytes(limit)}`;
  }
  return null;
}

/** What an admin should know before choosing a model this server can run, or null. */
export function modelWarning({ slowWithoutGpu }) {
  return slowWithoutGpu && gpuBackend() === 'none'
    ? 'Without a GPU, a caption takes about as long to make as the video lasts, or longer'
    : null;
}

/**
 * What a picker offers: the catalog, plus the configured model when it was set
 * by hand to one the catalog does not list.
 */
export function selectableModels(configuredModel) {
  const known = CAPTION_MODELS.some((model) => model.name === configuredModel);
  if (known || !isModelName(configuredModel)) return [...CAPTION_MODELS];
  return [
    ...CAPTION_MODELS,
    {
      name: configuredModel,
      label: configuredModel,
      note: null,
      downloadBytes: null,
      memoryBytes: null,
      slowWithoutGpu: false,
    },
  ];
}
