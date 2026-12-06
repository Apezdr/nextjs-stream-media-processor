// lib/processRunner.mjs
import { spawn } from 'child_process';

/**
 * Run a Python script, log what it prints, and resolve/reject on exit.
 *
 * What the script prints always goes to the caller's logger: stdout at info,
 * stderr at warn, each under the label. There is no file to send it to
 * instead, in debug mode or any other: a job's output belongs in the
 * processor's log, where the Logs page and the telemetry read it.
 *
 * @param {Object} opts
 * @param {string} opts.scriptPath  – Full path to the script to run
 * @param {string[]} [opts.args]    – Any CLI args to pass
 * @param {string} opts.label       – A short label for your logger
 * @param {import('./lib/logger').Logger} opts.logger – Your category logger
 * @param {NodeJS.ProcessEnv} [opts.env] – Environment variables (PYTHON_EXECUTABLE names the interpreter)
 */
export async function runPython({
  scriptPath,
  args = [],
  label,
  logger,
  env = process.env,
}) {
  // choose python executable
  const python = env.PYTHON_EXECUTABLE ||
                 (process.platform === 'win32' ? 'python' : 'python3');

  // build spawn args
  const spawnArgs = [ scriptPath, ...args ];

  const child = spawn(python, spawnArgs, {
    env,
    stdio: ['ignore', 'pipe', 'pipe']  // stdin, stdout, stderr
  });

  child.stdout.on('data', d => logger.info(`[${label}] ${d.toString().trim()}`));
  child.stderr.on('data', d => logger.warn(`[${label}] ${d.toString().trim()}`));

  return new Promise((resolve, reject) => {
    child.on('error', err => {
      logger.error(`${label}: failed to start – ${err.message}`);
      reject(err);
    });
    child.on('close', (code, signal) => {
      if (signal) {
        const msg = `${label}: killed by signal ${signal}`;
        logger.error(msg);
        reject(new Error(msg));
      } else if (code !== 0) {
        const msg = `${label}: exited with code ${code}`;
        logger.error(msg);
        reject(new Error(msg));
      } else {
        logger.info(`${label}: completed successfully`);
        resolve();
      }
    });
  });
}
