// Linux QQ NT inspection and the bootstrap input for the native launcher.
// Derived from OpenQQ's src/qq.mjs and src/env.mjs (AGPL-3.0-or-later); the Windows/PE half is removed.
import { existsSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';

// QQ builds the upstream project ran against on a real client (launch, login, messages).
export const verifiedVersions = ['9.9.33-52230', '9.9.37-54395'];
const requiredNapiExports = [
  'qq_magic_napi_register', 'napi_get_global', 'napi_set_named_property', 'napi_create_string_utf8', 'napi_run_script',
  'napi_open_escapable_handle_scope', 'napi_close_escapable_handle_scope', 'napi_escape_handle',
  'napi_is_exception_pending', 'napi_get_and_clear_last_exception',
];
const versionPattern = /^\d+\.\d+\.\d+(?:[-_+.\w]*)?$/;

export function readELF64Info(bytes) {
  const none = { valid: false, arch: null, exports: new Set() };
  if (!Buffer.isBuffer(bytes) || bytes.length < 64 || bytes.readUInt32BE(0) !== 0x7f454c46) return none;
  if (bytes[4] !== 2 || bytes[5] !== 1) return { ...none, valid: true };
  const type = bytes.readUInt16LE(16);
  const machine = bytes.readUInt16LE(18);
  const arch = machine === 0x3e ? 'x64' : machine === 0xb7 ? 'arm64' : null;
  if ((type !== 2 && type !== 3) || !arch) return { ...none, valid: true };
  const shoff = Number(bytes.readBigUInt64LE(40));
  const shentsize = bytes.readUInt16LE(58);
  const shnum = bytes.readUInt16LE(60);
  const exports = new Set();
  if (Number.isSafeInteger(shoff) && shoff > 0 && shentsize >= 64 && shnum > 0 && shoff + shnum * shentsize <= bytes.length) {
    const sections = [];
    for (let i = 0; i < shnum; i++) {
      const base = shoff + i * shentsize;
      sections.push({ type: bytes.readUInt32LE(base + 4), offset: Number(bytes.readBigUInt64LE(base + 24)),
        size: Number(bytes.readBigUInt64LE(base + 32)), link: bytes.readUInt32LE(base + 40), entsize: Number(bytes.readBigUInt64LE(base + 56)) });
    }
    for (const sec of sections) {
      if (sec.type !== 11) continue; // SHT_DYNSYM
      const strtab = sections[sec.link];
      if (!strtab || strtab.type !== 3 || strtab.offset + strtab.size > bytes.length || sec.offset + sec.size > bytes.length) continue;
      const entsize = sec.entsize >= 24 ? sec.entsize : 24;
      const count = Math.min(Math.floor(sec.size / entsize), 500000);
      for (let i = 0; i < count; i++) {
        const sym = sec.offset + i * entsize;
        const name = bytes.readUInt32LE(sym);
        const bind = bytes.readUInt8(sym + 4) >> 4;
        if (name === 0 || bytes.readUInt16LE(sym + 6) === 0 || (bind !== 1 && bind !== 2) || name >= strtab.size) continue;
        const start = strtab.offset + name;
        const end = bytes.indexOf(0, start);
        const limit = Math.min(end >= 0 ? end : Infinity, start + 256, strtab.offset + strtab.size);
        exports.add(bytes.subarray(start, limit).toString('utf8'));
      }
    }
  }
  return { valid: true, arch, exports };
}

function insideRoot(prefix, target, message) {
  const resolved = realpathSync(target);
  if (!resolved.startsWith(prefix)) throw new Error(message);
  return resolved;
}

export function inspectQQ(root) {
  if (typeof root !== 'string' || !root.trim() || root.trim().startsWith('//')) throw new Error('QQ 安装目录无效');
  root = realpathSync(resolve(root));
  const prefix = root.endsWith(sep) ? root : root + sep;
  if (!existsSync(join(root, 'qq')) || !existsSync(join(root, 'resources', 'app', 'package.json'))) {
    throw new Error(`${root} 不像是 Linux QQ NT 安装目录（缺少 qq 或 resources/app/package.json）`);
  }
  const executable = insideRoot(prefix, join(root, 'qq'), 'QQ 主程序超出安装目录');
  const appDir = insideRoot(prefix, join(root, 'resources', 'app'), 'QQ 应用目录超出安装目录');
  const metadata = JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf8'));
  if (typeof metadata.version !== 'string' || !versionPattern.test(metadata.version)) throw new Error('QQ 当前版本字段无效');
  const wrapper = insideRoot(prefix, join(appDir, 'wrapper.node'), 'QQ 原生模块超出安装目录');
  if (!statSync(executable).isFile() || !statSync(wrapper).isFile()) throw new Error('QQ 安装不完整');
  const runtime = readELF64Info(readFileSync(executable));
  const addon = readELF64Info(readFileSync(wrapper));
  const missingExports = runtime.arch ? requiredNapiExports.filter(name => !runtime.exports.has(name)) : requiredNapiExports;
  return {
    root, executable, wrapper, version: metadata.version, arch: runtime.arch,
    targetMatch: verifiedVersions.includes(metadata.version), missingExports,
    supported: Boolean(runtime.arch && addon.arch === runtime.arch && (!metadata.eleArch || metadata.eleArch === runtime.arch) && !missingExports.length),
  };
}

// Linux QQ stores downloaded hot-updates under $XDG_CONFIG_HOME/QQ/versions/<curVersion>.
export function resolveLinuxWrapper(qq, configHome = process.env.XDG_CONFIG_HOME || join(homedir(), '.config')) {
  try {
    const versionsRoot = realpathSync(join(configHome, 'QQ', 'versions'));
    const prefix = versionsRoot.endsWith(sep) ? versionsRoot : versionsRoot + sep;
    const cfg = JSON.parse(readFileSync(join(versionsRoot, 'config.json'), 'utf8'));
    if (typeof cfg?.curVersion !== 'string' || !versionPattern.test(cfg.curVersion)) return qq.wrapper;
    const verDir = realpathSync(join(versionsRoot, cfg.curVersion));
    if (!verDir.startsWith(prefix)) return qq.wrapper;
    for (const candidate of [join(verDir, 'resources', 'app', 'wrapper.node'), join(verDir, 'wrapper.node')]) {
      if (!existsSync(candidate)) continue;
      const resolved = realpathSync(candidate);
      if (resolved.startsWith(prefix) && statSync(resolved).isFile() && readELF64Info(readFileSync(resolved)).arch === qq.arch) return resolved;
    }
  } catch { /* Fall back to the base installation's wrapper.node. */ }
  return qq.wrapper;
}

// The four lines the native launcher reads from stdin; the IPC path and token never appear on a command line.
// `options` reaches the in-QQ receiver (watched groups and what to fetch for them).
export function bootstrapInput({ executable, wrapper, dll, payload, pipe, token, options }) {
  for (const value of [executable, wrapper, dll, payload, pipe, token]) {
    if (typeof value !== 'string' || !value || /[\0\r\n]/.test(value)) throw new Error('原生引导配置无效');
  }
  const source = `(() => { const load = typeof require === 'function' ? require : process.getBuiltinModule?.('module')?.createRequire(process.execPath) ?? process.mainModule?.require.bind(process.mainModule); if (!load) throw new Error('QQ 没有可用 CommonJS 入口'); try { return load(${JSON.stringify(payload)}).startNative(${JSON.stringify(options ? { pipe, token, options } : { pipe, token })}, globalThis.__openqq_exports); } finally { delete globalThis.__openqq_exports; } })()`;
  return [executable, wrapper, dll, source].join('\n') + '\n';
}

export function detectQQRoot() {
  const candidates = [process.env.OPENMUSE_QQ_ROOT, '/opt/QQ', '/usr/lib/qq', '/usr/share/qq', join(homedir(), '.local', 'share', 'QQ')];
  for (const bin of ['/usr/bin/qq', '/usr/local/bin/qq']) {
    try { if (existsSync(bin)) candidates.push(dirname(realpathSync(bin))); } catch { /* ignore */ }
  }
  return candidates.find(dir => dir && existsSync(join(dir, 'qq')) && existsSync(join(dir, 'resources', 'app', 'package.json'))) ?? null;
}

export function isQQProcessRunning(procRoot = '/proc') {
  try {
    for (const entry of readdirSync(procRoot)) {
      if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue;
      try {
        if (basename(readlinkSync(join(procRoot, entry, 'exe')).replace(/ \(deleted\)$/, '')) === 'qq') return true;
      } catch {
        try { if (readFileSync(join(procRoot, entry, 'comm'), 'utf8').trim() === 'qq') return true; } catch { /* exited */ }
      }
    }
  } catch { /* ignore */ }
  return false;
}

export function probeNative(projectDir) {
  const launcher = join(projectDir, 'native', 'bin', 'openqq-launch');
  const dll = join(projectDir, 'native', 'bin', 'openqq-bootstrap.so');
  const ready = process.platform === 'linux' && ['x64', 'arm64'].includes(process.arch) && existsSync(launcher) && existsSync(dll);
  return { launcher, dll, ready, error: ready ? null : '缺少原生引导器，请先运行 npm run build:native（仅支持 Linux x64/arm64）' };
}
