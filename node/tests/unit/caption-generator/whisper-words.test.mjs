/**
 * transcribeWords: what whisper-cli is asked, and how its tokens become words.
 * whisper-cli itself is a stand-in that writes the JSON it would.
 */

import { describe, it, expect, beforeEach, afterAll, jest } from '@jest/globals';
import { EventEmitter } from 'events';
import { promises as fs } from 'fs';
import { join } from 'path';
import os from 'os';

const dir = await fs.mkdtemp(join(os.tmpdir(), 'whisper-words-'));
process.env.WHISPER_MODELS_DIR = dir;

let whisper;
const spawn = jest.fn((_bin, args) => {
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
  Promise.resolve(whisper(args)).then((code) => child.emit('close', code, null));
  return child;
});
jest.unstable_mockModule('child_process', () => ({ spawn }));

const { transcribeWords } = await import('../../../lib/whisper.mjs');

const wavPaths = [join(dir, 'a.wav'), join(dir, 'b.wav')];
/** whisper-cli's full JSON for segments given as [text, centiseconds] tokens; text may be bytes. */
function jsonOf(...segments) {
  const token = ([text, at]) =>
    Buffer.concat([Buffer.from('{"text": "'), Buffer.from(text), Buffer.from(`", "t_dtw": ${at}}`)]);
  const list = (parts) => Buffer.concat(parts.flatMap((part, i) => (i ? [Buffer.from(','), part] : [part])));
  const segment = (tokens) => Buffer.concat([Buffer.from('{"tokens": ['), list(tokens.map(token)), Buffer.from(']}')]);
  return Buffer.concat([Buffer.from('{"transcription": ['), list(segments.map(segment)), Buffer.from(']}')]);
}

describe('transcribeWords', () => {
  beforeEach(async () => {
    spawn.mockClear();
    for (const model of ['small.en', 'large-v3-turbo-q5_0']) await fs.writeFile(join(dir, `ggml-${model}.bin`), 'model');
  });
  afterAll(() => fs.rm(dir, { recursive: true, force: true }));

  it('puts the tokens of each WAV together to words, timed by their first', async () => {
    whisper = async () => {
      await fs.writeFile(`${wavPaths[0]}.json`, jsonOf(
        [['[_BEG_]', -1], [' Syl', 120], ['ves', 130], ['ter', 141], ['.', 160], ['[_TT_150]', 160]],
        [['Wh', 300], ['o', 310], [' ma', 350], [Buffer.from([0xc3]), 360], [Buffer.from([0xb1]), 365], ['ana', 370]],
      ));
      await fs.writeFile(`${wavPaths[1]}.json`, jsonOf());
      return 0;
    };

    expect(await transcribeWords({ wavPaths, modelName: 'small.en' })).toEqual([
      [{ at: 1.2, text: ' Sylvester.' }, { at: 3, text: 'Who' }, { at: 3.5, text: ' mañana' }],
      [],
    ]);
    expect((await fs.readdir(dir)).filter((name) => name.endsWith('.json'))).toEqual([]);
  });

  it('asks for the words to be aligned with the sound, under the name whisper.cpp has for the model', async () => {
    whisper = async () => {
      for (const wavPath of wavPaths) await fs.writeFile(`${wavPath}.json`, jsonOf());
      return 0;
    };
    await transcribeWords({ wavPaths, modelName: 'large-v3-turbo-q5_0', language: 'es', threads: 2 });
    await transcribeWords({ wavPaths, modelName: 'small.en' });

    const [turbo, small] = spawn.mock.calls.map(([, args]) => args.join(' '));
    expect(turbo).toContain('-l es -t 2 -dtw large.v3.turbo -nfa');
    expect(turbo).toContain(`-f ${wavPaths[0]} -f ${wavPaths[1]}`);
    expect(small).toContain('-dtw small.en -nfa');
  });

  it('fails when whisper-cli does, and leaves nothing behind', async () => {
    whisper = async () => {
      await fs.writeFile(`${wavPaths[0]}.json`, jsonOf());
      return 3;
    };
    await expect(transcribeWords({ wavPaths, modelName: 'small.en' })).rejects.toThrow(/exited with code 3/);
    expect((await fs.readdir(dir)).filter((name) => name.endsWith('.json'))).toEqual([]);
  });
});
