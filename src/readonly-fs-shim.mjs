import * as realFs from 'node:fs';
import { constants as fsConstants } from 'node:fs';

function readonlyError(op) {
  const err = new Error(`fs.${op}() is blocked under --policy readonly`);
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
  'writeFile', 'writeFileSync',
  'appendFile', 'appendFileSync',
  'rm', 'rmSync',
  'unlink', 'unlinkSync',
  'rmdir', 'rmdirSync',
  'mkdir', 'mkdirSync',
  'rename', 'renameSync',
  'copyFile', 'copyFileSync',
  'cp', 'cpSync',
  'chmod', 'chmodSync',
  'fchmod', 'fchmodSync',
  'lchmod', 'lchmodSync',
  'chown', 'chownSync',
  'fchown', 'fchownSync',
  'lchown', 'lchownSync',
  'truncate', 'truncateSync',
  'ftruncate', 'ftruncateSync',
  'symlink', 'symlinkSync',
  'link', 'linkSync',
  'mkdtemp', 'mkdtempSync',
  'createWriteStream',
  'write', 'writeSync', 'writev', 'writevSync',
  'utimes', 'utimesSync', 'futimes', 'futimesSync', 'lutimes', 'lutimesSync',
]);

const blocked = (op) => (..._args) => { throw readonlyError(op); };

export const writeFile = blocked('writeFile');
export const writeFileSync = blocked('writeFileSync');
export const appendFile = blocked('appendFile');
export const appendFileSync = blocked('appendFileSync');
export const rm = blocked('rm');
export const rmSync = blocked('rmSync');
export const unlink = blocked('unlink');
export const unlinkSync = blocked('unlinkSync');
export const rmdir = blocked('rmdir');
export const rmdirSync = blocked('rmdirSync');
export const mkdir = blocked('mkdir');
export const mkdirSync = blocked('mkdirSync');
export const rename = blocked('rename');
export const renameSync = blocked('renameSync');
export const copyFile = blocked('copyFile');
export const copyFileSync = blocked('copyFileSync');
export const cp = blocked('cp');
export const cpSync = blocked('cpSync');
export const chmod = blocked('chmod');
export const chmodSync = blocked('chmodSync');
export const fchmod = blocked('fchmod');
export const fchmodSync = blocked('fchmodSync');
export const lchmod = blocked('lchmod');
export const lchmodSync = blocked('lchmodSync');
export const chown = blocked('chown');
export const chownSync = blocked('chownSync');
export const fchown = blocked('fchown');
export const fchownSync = blocked('fchownSync');
export const lchown = blocked('lchown');
export const lchownSync = blocked('lchownSync');
export const truncate = blocked('truncate');
export const truncateSync = blocked('truncateSync');
export const ftruncate = blocked('ftruncate');
export const ftruncateSync = blocked('ftruncateSync');
export const symlink = blocked('symlink');
export const symlinkSync = blocked('symlinkSync');
export const link = blocked('link');
export const linkSync = blocked('linkSync');
export const mkdtemp = blocked('mkdtemp');
export const mkdtempSync = blocked('mkdtempSync');
export const createWriteStream = blocked('createWriteStream');
export const write = blocked('write');
export const writeSync = blocked('writeSync');
export const writev = blocked('writev');
export const writevSync = blocked('writevSync');
export const utimes = blocked('utimes');
export const utimesSync = blocked('utimesSync');
export const futimes = blocked('futimes');
export const futimesSync = blocked('futimesSync');
export const lutimes = blocked('lutimes');
export const lutimesSync = blocked('lutimesSync');

export function open(path, flags, ...rest) {
  if (typeof flags !== 'function' && isWriteOpenFlag(flags)) {
    throw readonlyError('open');
  }
  return realFs.open(path, flags, ...rest);
}

export function openSync(path, flags, ...rest) {
  if (isWriteOpenFlag(flags)) {
    throw readonlyError('openSync');
  }
  return realFs.openSync(path, flags, ...rest);
}

export const {
  constants,
  access, accessSync,
  close, closeSync,
  createReadStream,
  exists, existsSync,
  fstat, fstatSync,
  lstat, lstatSync,
  opendir, opendirSync,
  read, readSync, readv, readvSync,
  readdir, readdirSync,
  readFile, readFileSync,
  readlink, readlinkSync,
  realpath, realpathSync,
  stat, statSync,
  statfs, statfsSync,
  watch, watchFile, unwatchFile,
  Dirent, Stats, ReadStream,
} = realFs;

import * as readonlyPromises from './readonly-fs-promises-shim.mjs';
export const promises = readonlyPromises;

const defaultExport = Object.create(null);
for (const key of Object.keys(realFs)) {
  if (BLOCKED_OPS.has(key)) defaultExport[key] = blocked(key);
  else if (key === 'open') defaultExport.open = open;
  else if (key === 'openSync') defaultExport.openSync = openSync;
  else if (key === 'promises') defaultExport.promises = readonlyPromises;
  else defaultExport[key] = realFs[key];
}

export default defaultExport;
