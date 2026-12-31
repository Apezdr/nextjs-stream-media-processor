/** Files that are read while they are written: one job per file, for as long as somebody reads it. */

import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { NobodyWaitsError, createGrowingFiles } from '../../../utils/growingFiles.mjs';

const settled = (promise) => promise.then(() => 'done', (error) => error);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe('createGrowingFiles', () => {
  let dir;
  let files;
  let target;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'growing-files-'));
    target = path.join(dir, 'clip.mp4');
    files = createGrowingFiles({ lanes: { one: 1 }, tempSuffix: '.part' });
  });
  afterEach(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  /** A job that is told what to do from outside. */
  function job() {
    const it = { started: Promise.withResolvers(), over: Promise.withResolvers(), runs: 0 };
    it.produce = async (output) => {
      it.runs += 1;
      it.output = output;
      output.signal.addEventListener('abort', () => it.over.reject(output.signal.reason));
      it.started.resolve();
      await it.over.promise;
    };
    it.write = (text) => it.output.write(Buffer.from(text));
    return it;
  }
  const all = async (reader) => {
    const pieces = [];
    for await (const piece of reader.read()) pieces.push(piece);
    return Buffer.concat(pieces).toString();
  };

  it('gives a reader what is there at once, and the rest as it comes', async () => {
    const making = job();
    const reader = files.join(target, 'one', making.produce);
    await making.started.promise;
    await making.write('first ');
    await reader.begun;
    const pieces = reader.read();
    expect((await pieces.next()).value.toString()).toBe('first ');
    const second = pieces.next();
    await making.write('second');
    expect((await second).value.toString()).toBe('second');
    expect(await fs.readdir(dir)).toEqual([expect.stringMatching(/\.part$/)]); // not under its own name yet
    making.over.resolve();
    expect((await pieces.next()).done).toBe(true);
    await reader.finished;
    expect(await fs.readdir(dir)).toEqual(['clip.mp4']);
  });

  it('lets a late reader join, from the start of the file', async () => {
    const making = job();
    const early = files.join(target, 'one', making.produce);
    await making.started.promise;
    await making.write('all of ');
    const late = files.join(target, 'one', () => { throw new Error('a second job'); });
    const texts = Promise.all([all(early), all(late)]);
    await making.write('it');
    making.over.resolve();
    expect(await texts).toEqual(['all of it', 'all of it']);
    expect(making.runs).toBe(1);
  });

  it('stops the job when its last reader leaves, and starts afresh for the next', async () => {
    const making = job();
    const [a, b] = [0, 1].map(() => files.join(target, 'one', making.produce));
    await making.started.promise;
    await making.write('some');
    a.leave();
    a.leave(); // twice is once
    expect(making.output.signal.aborted).toBe(false);
    b.leave();
    expect(making.output.signal.aborted).toBe(true);
    expect(b.failure).toBeInstanceOf(NobodyWaitsError);

    const again = job();
    const next = files.join(target, 'one', again.produce);
    await again.started.promise; // the only place in the lane is free
    await again.write('new');
    again.over.resolve();
    await next.finished;
    expect(await fs.readFile(target, 'utf8')).toBe('new');
    expect(await fs.readdir(dir)).toEqual(['clip.mp4']);
  });

  it('never runs a job whose readers left while it waited its turn', async () => {
    const [running, waiting, last] = [job(), job(), job()];
    const first = files.join(target, 'one', running.produce);
    await running.started.promise;
    files.join(path.join(dir, 'b.mp4'), 'one', waiting.produce).leave();
    const third = files.join(path.join(dir, 'c.mp4'), 'one', last.produce);
    await running.write('x');
    running.over.resolve();
    await first.finished;
    await last.started.promise;
    expect(waiting.runs).toBe(0);
    await last.write('y');
    last.over.resolve();
    await third.finished;
  });

  it('tells every reader of a file that was cut short, and keeps nothing of it', async () => {
    const making = job();
    const reader = files.join(target, 'one', making.produce);
    await making.started.promise;
    await making.write('half');
    const pieces = reader.read();
    await pieces.next();
    const broken = new Error('fell over');
    making.over.reject(broken);
    await expect(pieces.next()).rejects.toBe(broken);
    expect(await settled(reader.finished)).toBe(broken);
    expect(reader.failure).toBe(broken);
    await expect(reader.read().next()).rejects.toBe(broken); // one that only begins to read now
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it('fails a job that wrote nothing', async () => {
    const reader = files.join(target, 'one', async () => {});
    expect((await settled(reader.begun)).message).toMatch(/Nothing was written/);
    await pause(0);
    expect(await fs.readdir(dir)).toEqual([]);
  });
});
