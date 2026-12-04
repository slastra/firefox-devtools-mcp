/**
 * Detects a profile that another running Firefox already holds, so a second
 * launch can fail with a clear reason instead of Firefox handing the launch to
 * the running instance (opening a stray tab there) and exiting with status 0.
 */

import { readFileSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';

export interface ProcessEntry {
  pid: number;
  name: string;
}

export interface ProfileLockHolder {
  pid: number;
  /** The holder followed by its ancestors, when the platform exposes /proc. */
  chain: ProcessEntry[];
}

const MAX_CHAIN_LENGTH = 5;

/**
 * Unix Firefox records its owner as a symlink named "lock" whose target is
 * "<ip>:+<pid>" (older builds omit the "+"). Other platforms have no symlink.
 */
export function readProfileLockPid(profilePath: string): number | null {
  let target: string;
  try {
    target = readlinkSync(join(profilePath, 'lock'));
  } catch {
    return null;
  }
  const match = /:\+?(\d+)$/.exec(target);
  return match ? Number(match[1]) : null;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function readProcStat(pid: number): { name: string; ppid: number } | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    // The command name is parenthesised and may itself contain spaces or parentheses.
    const open = stat.indexOf('(');
    const close = stat.lastIndexOf(')');
    const ppid = Number(stat.slice(close + 2).split(' ')[1]);
    return { name: stat.slice(open + 1, close), ppid };
  } catch {
    return null;
  }
}

function processChain(pid: number): ProcessEntry[] {
  const chain: ProcessEntry[] = [];
  let current = pid;
  while (chain.length < MAX_CHAIN_LENGTH && current > 1) {
    const stat = readProcStat(current);
    if (!stat) {
      break;
    }
    chain.push({ pid: current, name: stat.name });
    current = stat.ppid;
  }
  return chain;
}

/**
 * Returns the live process holding the profile, mirroring Firefox's own rule:
 * the lock counts while the recorded pid exists.
 */
export function findProfileLockHolder(profilePath: string): ProfileLockHolder | null {
  const pid = readProfileLockPid(profilePath);
  if (pid === null || !isAlive(pid)) {
    return null;
  }
  return { pid, chain: processChain(pid) };
}

/** Part of the profile lock error, for the callers that react to it. */
export const PROFILE_IN_USE = 'Only one Firefox can use a profile at a time';

export function formatProfileLockError(
  profilePath: string,
  holder: ProfileLockHolder,
  selfPid: number = process.pid
): string {
  const chain = holder.chain
    .map(({ pid, name }) => `${name} ${pid}${pid === selfPid ? ' (this server)' : ''}`)
    .join(' <- ');
  const owner = chain ? ` (${chain})` : '';
  return (
    `Firefox profile ${profilePath} is in use by Firefox pid ${holder.pid}${owner}. ` +
    `${PROFILE_IN_USE}, so another MCP client is most likely ` +
    'driving it. Close that browser or end the session that owns it, then retry.'
  );
}
