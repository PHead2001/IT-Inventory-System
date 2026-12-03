import { createRequire } from 'node:module';
import { resolve, dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);

export const browserInstallArgs = Object.freeze([
  'install',
  '--with-deps',
  '--only-shell',
  'chromium',
]);

// Hosted runners start clean, so CI always installs the pinned Chromium shell.
export function installCiBrowser({ run = spawnSync, env = process.env } = {}) {
  const result = run(
    process.execPath,
    [
      join(dirname(require.resolve('playwright/package.json')), 'cli.js'),
      ...browserInstallArgs,
    ],
    {
      stdio: 'inherit',
      env: { ...env, PLAYWRIGHT_DOWNLOAD_CONNECTION_TIMEOUT: '120000' },
    },
  );
  if (result.error) throw result.error;
  return result.status ?? 1;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
)
  process.exitCode = installCiBrowser();
