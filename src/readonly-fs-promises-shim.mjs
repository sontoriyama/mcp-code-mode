import * as realFsp from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';

function readonlyError(op) {
  const err = new Error(`fs.promises.${op}() is blocked under --policy readonly`);
  err.name = 'ReadOnlyPolicyBlockedError';
  err.code = 'READONLY_POLICY_BLOCKED';
  return err;
}

function isWriteOpenFlag(flags) {
  if (flags === undefined || flags === null) return false;
  if (typeof flags === 'string') {
    return !/^(?:r|rs|sr)$/.test(flags.trim());
  }
  if (typeof flags === 'number') {
    const writeMask = (fsConstants.O_WRONLY ?? 1)
      | (fsConstants.O_RDWR ?? 2)
      | (fsConstants.O_CREAT ?? 0)
      | (fsConstants.O_TRUNC ?? 0)
      | (fsConstants.O_APPEND ?? 0);
    return (flags & writeMask) !== 0;
  }
  return true;
}

const BLOCKED_OPS = new Set([
  'writeFile', 'appendFile', 'rm', 'unlink', 'rmdir', 'mkdir', 'rename',
  'copyFile', 'cp', 'chmod', 'lchmod', 'chown', 'lchown', 'truncate',
  'symlink', 'link', 'mkdtemp', 'utimes', 'lutimes', 'watch',
]);

function assertReadOptions(options, op) {
  const flag = options && typeof options === 'object' ? options.flag : undefined;
  if (flag !== undefined && isWriteOpenFlag(flag)) throw readonlyError(op);
}

// A read-only FileHandle still exposes metadata mutators (chmod/chown/utimes/truncate) and
// write methods, so every handle returned by this shim is wrapped to reject them.
const HANDLE_BLOCKED = new Set([
  'write', 'writev', 'writeFile', 'appendFile', 'truncate',
  'chmod', 'chown', 'utimes', 'createWriteStream',
]);

function guardFileHandle(handle) {
  return new Proxy(handle, {
    get(target, prop) {
      if (typeof prop === 'string' && HANDLE_BLOCKED.has(prop)) {
        return async () => { throw readonlyError(`FileHandle.${prop}`); };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

const blocked = (op) => async () => { throw readonlyError(op); };

export const writeFile = blocked('writeFile');
export const appendFile = blocked('appendFile');
export const rm = blocked('rm');
export const unlink = blocked('unlink');
export const rmdir = blocked('rmdir');
export const mkdir = blocked('mkdir');
export const rename = blocked('rename');
export const copyFile = blocked('copyFile');
export const cp = blocked('cp');
export const chmod = blocked('chmod');
export const lchmod = blocked('lchmod');
export const chown = blocked('chown');
export const lchown = blocked('lchown');
export const truncate = blocked('truncate');
export const symlink = blocked('symlink');
export const link = blocked('link');
export const mkdtemp = blocked('mkdtemp');
export const utimes = blocked('utimes');
export const lutimes = blocked('lutimes');
// fs.promises.watch() returns an AsyncIterable synchronously, not a Promise.
// Throw synchronously so both `for await (const e of watch(dir))` and `await watch(dir)`
// fail cleanly with READONLY_POLICY_BLOCKED.
export const watch = () => { throw readonlyError('watch'); };

export async function open(path, flags, ...rest) {
  if (isWriteOpenFlag(flags)) {
    throw readonlyError('open');
  }
  return guardFileHandle(await realFsp.open(path, flags, ...rest));
}

export async function readFile(path, options) {
  assertReadOptions(options, 'readFile');
  return realFsp.readFile(path, options);
}

export const {
  constants,
  access,
  lstat,
  opendir,
  readdir,
  readlink,
  realpath,
  stat,
  statfs,
} = realFsp;

const defaultExport = Object.create(null);
for (const key of Object.keys(realFsp)) {
  // Never re-export the original module through `default` (fs/promises bypass).
  if (key === 'default') continue;
  if (key === 'watch') defaultExport.watch = watch;
  else if (BLOCKED_OPS.has(key)) defaultExport[key] = blocked(key);
  else if (key === 'open') defaultExport.open = open;
  else if (key === 'readFile') defaultExport.readFile = readFile;
  else defaultExport[key] = realFsp[key];
}

export default defaultExport;
