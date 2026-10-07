// Vitest setup file
// This file runs before all tests

import { beforeAll, afterAll } from 'vitest';
import { execSync, execFileSync } from 'child_process';

const isWindows = process.platform === 'win32';

// Track if we're in cleanup mode
let isCleaningUp = false;

beforeAll(() => {
  // Setup code runs before all tests
});

afterAll(() => {
  // Global cleanup: kill any remaining Firefox/geckodriver processes
  cleanup();
});

/**
 * Cleanup function to kill leftover test Firefox and geckodriver processes
 * This ensures no zombie processes are left after test runs
 */
function cleanup() {
  if (isCleaningUp) {
    return; // Prevent recursive cleanup
  }
  isCleaningUp = true;

  if (isWindows) {
    cleanupWindows();
  } else {
    cleanupUnix();
  }
  isCleaningUp = false;
}

/**
 * Descendants of this worker only: a machine-wide pgrep would also kill Firefox
 * instances driven by other tools, such as a running MCP server.
 */
function browserDescendantsUnix(rootPid: number): number[] {
  const children = new Map<number, number[]>();
  const commands = new Map<number, string>();
  const output = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,args='], { encoding: 'utf-8' });
  for (const line of output.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!match) {
      continue;
    }
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    commands.set(pid, match[3] ?? '');
    children.set(ppid, [...(children.get(ppid) ?? []), pid]);
  }
  const found: number[] = [];
  const queue = [...(children.get(rootPid) ?? [])];
  while (queue.length > 0) {
    const pid = queue.shift()!;
    if (/firefox|geckodriver/.test(commands.get(pid) ?? '')) {
      found.push(pid);
    }
    queue.push(...(children.get(pid) ?? []));
  }
  return found;
}

function cleanupUnix() {
  try {
    for (const pid of browserDescendantsUnix(process.pid)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Ignore errors - process might already be dead
      }
    }
  } catch {
    // Ignore errors - processes might already be dead
  }
}

/**
 * Windows only. Retrieve all process ids matching the provided name and
 * optional command line pattern.
 */
function findWindowsProcessIds(imageName: string, commandLinePattern?: string): number[] {
  const filter = commandLinePattern
    ? `Name='${imageName}' AND CommandLine LIKE '%${commandLinePattern}%'`
    : `Name='${imageName}'`;
  const script =
    `Get-CimInstance Win32_Process -Filter "${filter}" | ` +
    'Select-Object -ExpandProperty ProcessId';
  const output = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }
  );
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^\d+$/.test(line))
    .map(Number);
}

function cleanupWindows() {
  try {
    const firefoxPids = findWindowsProcessIds('firefox.exe', '--marionette');
    for (const pid of firefoxPids) {
      try {
        // /T kills the whole process tree, replacing the Unix child-kill step
        execSync(`taskkill /PID ${pid} /T /F`, { stdio: 'ignore' });
      } catch {
        // Ignore errors - process might already be dead
      }
    }

    for (const pid of findWindowsProcessIds('geckodriver.exe')) {
      try {
        execSync(`taskkill /PID ${pid} /T /F`, { stdio: 'ignore' });
      } catch {
        // Ignore errors - process might already be dead
      }
    }

    if (firefoxPids.length > 0) {
      console.log('✅ Global cleanup: All test Firefox processes terminated');
    }
  } catch {
    // Ignore errors - processes might already be dead
  }
}

// Handle process termination signals
process.on('SIGINT', () => {
  console.log('\n🛑 SIGINT received, cleaning up Firefox processes...');
  cleanup();
  process.exit(0);
});

process.on('SIGTERM', () => {
  console.log('\n🛑 SIGTERM received, cleaning up Firefox processes...');
  cleanup();
  process.exit(0);
});

// Handle unhandled errors
process.on('uncaughtException', (error) => {
  console.error('❌ Uncaught exception:', error);
  cleanup();
  process.exit(1);
});

process.on('unhandledRejection', (reason) => {
  console.error('❌ Unhandled rejection:', reason);
  cleanup();
  process.exit(1);
});
