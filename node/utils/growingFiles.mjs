// utils/growingFiles.mjs
//
// Files that are read while they are written. The first request for one starts
// the job that makes it; whoever asks meanwhile joins and reads it from the
// start. When the job is done the file is renamed into place, so a file under
// its own name is always whole.
//
// A job is for its readers and nobody else: the last one to leave stops it.
// Going from title to title would otherwise leave an encode running behind
// every one of them, with the next clip waiting for a slot. (clipJobs.mjs does
// the opposite, for clips that will be wanted again.)

import { promises as fs } from 'fs';
import { randomUUID } from 'crypto';
import { dirname, join } from 'path';
import PQueue from 'p-queue';

/** The most that is read of a file at once. */
const CHUNK_BYTES = 256 * 1024;

/** What became of a file whose readers all left. */
export class NobodyWaitsError extends Error {
  constructor() {
    super('Everybody who asked for the file has left');
    this.name = 'NobodyWaitsError';
  }
}

/** A promise with its handles, whose rejection nobody has to be listening for. */
function outcome() {
  const it = Promise.withResolvers();
  it.promise.catch(() => {});
  return it;
}

class GrowingFile {
  readers = 0;
  #written = 0;
  #ended = false; // whole, or failed: see #failure
  #failure = null;
  #begun = outcome();
  #finished = outcome();
  #change = outcome();

  constructor(path, tempSuffix) {
    this.path = path;
    this.tempPath = join(dirname(path), `${randomUUID()}${tempSuffix}`);
    this.abort = new AbortController();
  }

  get begun() { return this.#begun.promise; }
  get finished() { return this.#finished.promise; }
  get failure() { return this.#failure; }

  #changed() {
    const { resolve } = this.#change;
    this.#change = outcome();
    resolve();
  }

  async make(produce) {
    const handle = await fs.open(this.tempPath, 'wx');
    try {
      await produce({
        path: this.tempPath,
        signal: this.abort.signal,
        write: async (piece) => {
          await handle.appendFile(piece);
          this.#written += piece.length;
          this.#begun.resolve();
          this.#changed();
        },
      });
    } finally {
      await handle.close();
    }
    this.abort.signal.throwIfAborted();
    if (this.#written === 0) throw new Error('Nothing was written to the file');
    await fs.rename(this.tempPath, this.path);
  }

  end(failure = null) {
    if (this.#ended) return;
    this.#ended = true;
    this.#failure = failure;
    if (failure) {
      this.#begun.reject(failure);
      this.#finished.reject(failure);
    } else {
      this.#finished.resolve();
    }
    this.#changed();
  }

  /**
   * The file from its first byte to its last, waiting for more to be written.
   * Throws when the job fails, so that what was cut short is not taken for whole.
   */
  async *read() {
    // Renamed when the job ended just now, and the same bytes in either place.
    const handle = await fs.open(this.tempPath, 'r')
      .catch(() => fs.open(this.path, 'r'))
      .catch((error) => { throw this.#failure ?? error; }); // a failed job takes its file with it
    try {
      for (let at = 0; ;) {
        // Taken before the look, so that nothing written in between is missed.
        const change = this.#change.promise;
        if (at < this.#written) {
          const { bytesRead, buffer } = await handle.read(Buffer.allocUnsafe(CHUNK_BYTES), 0, CHUNK_BYTES, at);
          at += bytesRead;
          yield buffer.subarray(0, bytesRead);
        } else if (this.#failure) {
          throw this.#failure;
        } else if (this.#ended) {
          return;
        } else {
          await change;
        }
      }
    } finally {
      await handle.close();
    }
  }
}

/**
 * @typedef {Object} FileReader
 * @property {Promise<void>} begun - There is something to read. Rejects if the job fails before that.
 * @property {Promise<void>} finished - The file is whole and under its own name. Rejects if the job fails.
 * @property {Error|null} failure - Why there will be no whole file, once that is known
 * @property {() => AsyncGenerator<Buffer>} read - The file as it grows, once it has begun
 * @property {() => void} leave - Call when this reader is done or gone. Safe to call more than once.
 */

/**
 * @param {Object} options
 * @param {Record<string, number>} options.lanes - How many jobs may run at once in each lane
 * @param {string} options.tempSuffix - How the name of an unfinished file ends
 */
export function createGrowingFiles({ lanes, tempSuffix }) {
  const queues = Object.fromEntries(Object.entries(lanes).map(([lane, concurrency]) => [lane, new PQueue({ concurrency })]));
  /** @type {Map<string, GrowingFile>} */
  const files = new Map();

  const forget = (file) => {
    if (files.get(file.path) === file) files.delete(file.path);
  };

  function start(path, lane, produce) {
    const file = new GrowingFile(path, tempSuffix);
    files.set(path, file);
    // The queue is not told of the signal: it would give a running job's place
    // away at once, while what the job runs may take a moment to stop.
    queues[lane]
      .add(async () => {
        file.abort.signal.throwIfAborted();
        await file.make(produce);
      })
      .then(
        () => file.end(),
        async (error) => {
          await fs.rm(file.tempPath, { force: true }).catch(() => {});
          file.end(error);
        }
      )
      .finally(() => forget(file));
    return file;
  }

  return {
    /**
     * Read the file at `path`, starting the job that makes it if nobody has.
     *
     * @param {string} path - Where the finished file goes
     * @param {string} lane
     * @param {(output: { path: string, signal: AbortSignal, write: (piece: Buffer) => Promise<void> }) => Promise<void>} produce
     *   Makes the file. Only the first reader's is used.
     * @returns {FileReader}
     */
    join(path, lane, produce) {
      const file = files.get(path) ?? start(path, lane, produce);
      file.readers += 1;
      let left = false;
      return {
        begun: file.begun,
        finished: file.finished,
        get failure() { return file.failure; },
        read: () => file.read(),
        leave() {
          if (left) return;
          left = true;
          file.readers -= 1;
          if (file.readers > 0) return;
          // Forgotten now, not when the job has stopped: whoever asks in
          // between must start a fresh one, not inherit this one.
          forget(file);
          const gone = new NobodyWaitsError();
          file.end(gone);
          file.abort.abort(gone);
        },
      };
    },
  };
}
