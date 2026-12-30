import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url));

describe.skipIf(process.platform === 'win32')('CLI resume cycle numbering', () => {
  it('does not repeat crashed cycle IDs or rotate back to the same task', () => {
    const dir = mkdtempSync(join(tmpdir(), 'toryo-resume-'));
    try {
      const bin = join(dir, 'bin');
      mkdirSync(bin);
      // Synthetic adapter failure; never invokes a real model.
      writeFileSync(join(bin, 'codex'), '#!/bin/sh\nprintf "ECONNREFUSED" >&2\nexit 1\n', { mode: 0o755 });
      writeFileSync(join(dir, 'toryo.config.json'), JSON.stringify({
        agents: { coder: { adapter: 'codex', strengths: ['code'], timeout: 10 } },
        tasks: [
          { id: 'alpha', name: 'Alpha', description: 'Synthetic first task' },
          { id: 'beta', name: 'Beta', description: 'Synthetic second task' },
        ],
        ratchet: { maxRetries: 0, gitStrategy: 'none' },
      }));
      function run() {
        const result = spawnSync(process.execPath, [cli, 'run', '--cycles', '1'], {
          cwd: dir, env: { ...process.env, PATH: bin + delimiter + process.env.PATH },
          encoding: 'utf8', timeout: 10000,
        });
        expect(result.error).toBeUndefined();
        expect(result.status, result.stdout + result.stderr).toBe(0);
        return result.stdout;
      }
      expect(run()).toMatch(/Cycle 1.*alpha/);
      expect(run()).toMatch(/Cycle 2.*beta/);
      const rows = readFileSync(join(dir, '.toryo', 'results.tsv'), 'utf8').trim().split('\n').slice(1)
        .map(line => line.split('\t'));
      expect(rows.map(row => [row[1], row[2], row[5]])).toEqual([
        ['1', 'alpha', 'crash'], ['2', 'beta', 'crash'],
      ]);
      const metrics = JSON.parse(readFileSync(join(dir, '.toryo', 'metrics.json'), 'utf8'));
      expect(metrics.totalTasks).toBe(0);
      expect(metrics.cyclesCompleted).toBe(0);

      // A prior skip must also advance the rotation. Ignore an incomplete
      // row and a non-integer cycle rather than jumping beyond real history.
      const ledger = join(dir, '.toryo', 'results.tsv');
      appendFileSync(ledger,
        '2026-01-01T00:00:00Z\t3\talpha\tsystem\t0.0\tskip\tInterrupted\n' +
        '2026-01-01T00:00:00Z\t999\n' +
        '2026-01-01T00:00:00Z\t500.5\talpha\tsystem\t0.0\tcrash\tInvalid cycle\n');
      expect(run()).toMatch(/Cycle 4.*beta/);

      // A newer scoring snapshot can precede the persistence of its row.
      writeFileSync(join(dir, '.toryo', 'metrics.json'), JSON.stringify({
        ...metrics, cyclesCompleted: 7,
      }));
      expect(run()).toMatch(/Cycle 8.*beta/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 25000);
});
