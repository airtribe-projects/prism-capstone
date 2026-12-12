import { spawn, spawnSync, type ChildProcess } from 'node:child_process';

/** Find a Python 3 interpreter on any OS (python3 on Linux/macOS, python or the `py` launcher on Windows). */
export function findPython(): { cmd: string; args: string[] } {
  const candidates: { cmd: string; args: string[] }[] = [
    { cmd: 'python3', args: [] },
    { cmd: 'python', args: [] },
    { cmd: 'py', args: ['-3'] },
  ];
  for (const c of candidates) {
    const r = spawnSync(c.cmd, [...c.args, '--version'], { encoding: 'utf8' });
    if (r.status === 0 && /Python 3/.test(`${r.stdout}${r.stderr}`)) return c;
  }
  throw new Error('Python 3 is required for the pack mock providers and smoke/load tests (tried python3, python, py -3).');
}

export function spawnPython(script: string, args: string[], opts: { env?: NodeJS.ProcessEnv; quiet?: boolean } = {}): ChildProcess {
  const py = findPython();
  return spawn(py.cmd, [...py.args, script, ...args], {
    stdio: opts.quiet ? 'ignore' : 'inherit',
    env: { ...process.env, ...opts.env, PYTHONUNBUFFERED: '1' },
  });
}

export async function waitForHttp(url: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1000) });
      if (res.ok) return;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${url}: ${(lastErr as Error)?.message ?? 'no response'}`);
}

export function killTree(child: ChildProcess | undefined): void {
  if (!child || child.killed || child.exitCode !== null) return;
  if (process.platform === 'win32' && child.pid) {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F']);
  } else {
    child.kill('SIGTERM');
  }
}
