/**
 * runPython (lib/processRunner.mjs): what a script prints goes to the caller's
 * logger, in debug mode too, and its exit decides the promise.
 *
 * These run real child processes. Node stands in for the interpreter
 * (PYTHON_EXECUTABLE), so the tests need no Python.
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { runPython } from '../../../lib/processRunner.mjs';

const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };

let dir;
const script = (source) => {
  const path = join(dir, 'script.cjs');
  writeFileSync(path, source);
  return path;
};
// NODE_OPTIONS is cleared so the stand-in prints nothing of its own (an
// inspector's "Debugger listening" line on stderr, say)
const run = (scriptPath, { env = {}, ...options } = {}) =>
  runPython({
    scriptPath,
    label: 'Job',
    logger,
    ...options,
    env: { ...process.env, NODE_OPTIONS: '', PYTHON_EXECUTABLE: process.execPath, ...env },
  });

beforeEach(() => {
  jest.clearAllMocks();
  dir = mkdtempSync(join(tmpdir(), 'runner-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('runPython', () => {
  it('logs what the script prints, stdout at info and stderr at warn, and resolves on a clean exit', async () => {
    const path = script(`process.stdout.write('3 posters\\n'); process.stderr.write('1 skipped\\n');`);

    await expect(run(path)).resolves.toBeUndefined();

    expect(logger.info.mock.calls).toEqual([['[Job] 3 posters'], ['Job: completed successfully']]);
    expect(logger.warn.mock.calls).toEqual([['[Job] 1 skipped']]);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('gives the script its arguments and its environment', async () => {
    const path = script(`process.stdout.write(process.argv.slice(2).join(',') + ' ' + process.env.RUNNER_TEST_VALUE);`);

    await run(path, { args: ['a', 'b'], env: { RUNNER_TEST_VALUE: 'from-env' } });

    expect(logger.info).toHaveBeenCalledWith('[Job] a,b from-env');
  });

  // Debug mode used to try to send the output to a cron.log in place of the
  // log, through the options `logFile` and `debug`. It never could, with the
  // file there or not, and warned so on every run.
  it.each([
    ['there is no such file', false],
    ['the file exists', true],
  ])('keeps the output in the log in debug mode when a log file is named and %s', async (_name, exists) => {
    const logFile = join(dir, 'cron.log');
    if (exists) writeFileSync(logFile, '');
    const path = script(`process.stdout.write('3 posters\\n');`);

    await run(path, { debug: true, logFile, env: { DEBUG: 'true', LOG_PATH: dir } });

    expect(logger.info.mock.calls).toEqual([['[Job] 3 posters'], ['Job: completed successfully']]);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(readdirSync(dir).sort()).toEqual(exists ? ['cron.log', 'script.cjs'] : ['script.cjs']);
    if (exists) expect(readFileSync(logFile, 'utf8')).toBe('');
  });

  it('rejects, with the exit code in the log, when the script exits with a code other than 0', async () => {
    const path = script(`process.stderr.write('no posters\\n'); process.exitCode = 3;`);

    await expect(run(path)).rejects.toThrow('Job: exited with code 3');

    expect(logger.warn).toHaveBeenCalledWith('[Job] no posters');
    expect(logger.error).toHaveBeenCalledWith('Job: exited with code 3');
    expect(logger.info).not.toHaveBeenCalledWith('Job: completed successfully');
  });

  it('rejects when the interpreter cannot be started', async () => {
    const path = script(`process.stdout.write('never runs');`);

    await expect(run(path, { env: { PYTHON_EXECUTABLE: join(dir, 'no-such-python') } })).rejects.toThrow(/ENOENT/);

    expect(logger.error).toHaveBeenCalledWith(expect.stringMatching(/^Job: failed to start/));
    expect(logger.info).not.toHaveBeenCalled();
  });
});
