import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
if (process.platform !== 'linux' || !['x64', 'arm64'].includes(process.arch)) {
  throw new Error('原生引导器仅支持 Linux x64 / arm64');
}
const build = join(root, '.runtime', 'native-build');
mkdirSync(build, { recursive: true });
// `--no-tests` (used by the Docker image) skips the mock QQ hosts the tests need.
const testing = process.argv.includes('--no-tests') ? 'OFF' : 'ON';
const args = ['-S', join(root, 'native'), '-B', build, '-DCMAKE_BUILD_TYPE=Release', `-DBUILD_TESTING=${testing}`];
// Use an installed compiler; never download a toolchain.
if (spawnSync('ninja', ['--version']).status === 0) args.push('-G', 'Ninja');
execFileSync('cmake', args, { stdio: 'inherit' });
execFileSync('cmake', ['--build', build, '--config', 'Release'], { stdio: 'inherit' });
