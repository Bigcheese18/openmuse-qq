// Linux cases of OpenQQ's test/native-bootstrap.test.mjs: the real launcher and LD_PRELOAD bootstrap
// against mock QQ hosts built from test/native-fixture.cpp (no real QQ is started).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { bootstrapInput } from '../src/qq.mjs';

const root = resolve(import.meta.dirname, '..');
const build = join(root, '.runtime', 'native-build');
const launcher = join(root, 'native', 'bin', 'openqq-launch');
const dll = join(root, 'native', 'bin', 'openqq-bootstrap.so');
const host = join(build, 'openqq-fixture');
const runtimeLib = join(build, 'QQNT.so');
const linux = process.platform === 'linux';

function killFixture(pid) { if (pid) try { process.kill(Number(pid), 'SIGKILL'); } catch {} }
const stagesOf = diagnostics => diagnostics.trim().split('\n').filter(Boolean).map(line => JSON.parse(line.slice('[OpenQQ/native] '.length)));

async function run(t, { mode, executable, wrapper, dllPath = dll, output }) {
  for (const path of [output, output + '.return']) rmSync(path, { force: true });
  const env = { ...process.env, OPENQQ_FIXTURE_OUTPUT: output, ...(mode ? { OPENQQ_FIXTURE_MODE: mode } : {}) };
  const child = spawn(launcher, [], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let diagnostics = '', cancelled = false;
  child.stderr.setEncoding('utf8').on('data', chunk => {
    diagnostics += chunk;
    if (mode === 'cancel' && !cancelled && diagnostics.includes('runtime_found')) { cancelled = true; child.stdin.end(); }
  });
  child.stdout.resume();
  child.stdin.on('error', () => {});
  t.after(() => { if (child.exitCode === null) child.stdin.end(); killFixture(diagnostics.match(/"pid":(\d+)/)?.[1]); });
  child.stdin.write(bootstrapInput({ executable, wrapper, dll: dllPath, payload: join(root, 'native', 'session.cjs'),
    pipe: '/tmp/openmuse-fixture.sock', token: 'fixture-only' }));
  const code = await new Promise((done, fail) => { child.once('exit', done); child.once('error', fail); });
  return { code, diagnostics };
}

for (const [mode, expectedCode, expectedReturn] of [
  ['main', 0, 'escaped replacement'], ['worker', 0, 'escaped replacement'],
  ['original-error', 1, 'original exception preserved'], ['script-error', 1, 'script exception cleared'],
  ['bad-dll', 1, null], ['cancel', 1, null], ['exit', 1, null],
]) {
  test('native bootstrap: ' + mode, { skip: !linux, timeout: 45000 }, async t => {
    assert.ok(existsSync(host), 'run npm run build:native first');
    const output = join(build, 'evaluated-' + mode + '.txt');
    const badDll = join(build, 'invalid.so');
    if (mode === 'bad-dll') writeFileSync(badDll, 'invalid fixture native module');
    const { code, diagnostics } = await run(t, { mode, executable: host, wrapper: runtimeLib, dllPath: mode === 'bad-dll' ? badDll : dll, output });
    assert.equal(code, expectedCode, diagnostics);
    const stages = stagesOf(diagnostics);
    if (!['cancel', 'bad-dll'].includes(mode)) {
      assert.ok(stages.some(e => e.stage === 'addon_register' && e.name === 'wrapper' && !e.target), diagnostics);
      assert.ok(stages.some(e => e.stage === 'addon_register' && e.name === 'QQNT' && e.target), diagnostics);
    }
    if (expectedCode === 0) {
      assert.ok(stages.some(e => e.stage === 'bootstrapped'), diagnostics);
      assert.match(readFileSync(output, 'utf8'), /\.startNative\(/);
      assert.match(readFileSync(output, 'utf8'), /fixture-only/);
    } else assert.ok(stages.some(e => e.stage === 'error'), diagnostics);
    if (mode === 'exit') {
      assert.match(stages.find(e => e.stage === 'error').error, /exit code 77.*stage: running the bootstrap script/, diagnostics);
      return;
    }
    if (expectedReturn === null) return;
    for (let attempt = 0; attempt < 40 && !existsSync(output + '.return'); attempt++) await delay(50);
    assert.equal(readFileSync(output + '.return', 'utf8'), expectedReturn, diagnostics);
  });
}

test('native bootstrap intercepts main-executable qq_magic_napi_register during dlopen(.node)', { skip: !linux, timeout: 45000 }, async t => {
  const exeHost = join(build, 'openqq-fixture-exe');
  const addonNode = join(build, 'fixture-wrapper.node');
  assert.ok(existsSync(exeHost) && existsSync(addonNode), 'run npm run build:native first');
  const output = join(build, 'evaluated-linux-main-exe.txt');
  const { code, diagnostics } = await run(t, { executable: exeHost, wrapper: addonNode, output });
  assert.equal(code, 0, diagnostics);
  const stages = stagesOf(diagnostics);
  for (const stage of ['runtime_found', 'bootstrapped']) assert.ok(stages.some(e => e.stage === stage), diagnostics);
  assert.match(readFileSync(output, 'utf8'), /\.startNative\(/);
  for (let attempt = 0; attempt < 40 && !existsSync(output + '.return'); attempt++) await delay(50);
  assert.equal(readFileSync(output + '.return', 'utf8'), 'escaped replacement', diagnostics);
});

test('stdin serialization escapes the source and rejects extra lines', () => {
  const config = { executable: host, wrapper: runtimeLib, dll, payload: '/中文 path/session.cjs', pipe: '/tmp/x.sock', token: 'fixture-only' };
  const lines = bootstrapInput(config).trimEnd().split('\n');
  assert.equal(lines.length, 4);
  const native = { startNative(value, exports) { assert.deepEqual(value, { pipe: config.pipe, token: config.token }); return exports; } };
  const global = { __openqq_exports: { valid: true } };
  const result = Function('require', 'globalThis', `return ${lines[3]}`)(path => { assert.equal(path, config.payload); return native; }, global);
  assert.deepEqual(result, { valid: true });
  assert.equal(Object.hasOwn(global, '__openqq_exports'), false);
  for (const token of ['bad\nline', 'bad\rline', 'bad\0line']) assert.throws(() => bootstrapInput({ ...config, token }));
});
