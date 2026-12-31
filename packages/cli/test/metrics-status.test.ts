import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url));

describe('CLI metrics status', () => {
  it('does not report malformed ledger rows as real cycles or scores', () => {
    const dir = mkdtempSync(join(tmpdir(), 'toryo-ledger-'));
    try {
      writeFileSync(join(dir, 'toryo.config.json'), JSON.stringify({
        agents: { coder: { adapter: 'codex', strengths: ['code'] } }, tasks: [],
      }));
      mkdirSync(join(dir, '.toryo'));
      const ledger = [
        'timestamp\tcycle\ttask\tagent\tscore\tstatus\tdescription',
        '2026-01-01T00:00:00Z\t1\talpha\tcoder\t8.0\tkeep\tValid',
        '2026-01-01T00:00:00Z\t999',
        '2026-01-01T00:00:00Z\t2.5\tbeta\tcoder\t9.0\tkeep\tInvalid cycle',
        '2026-01-01T00:00:00Z\t2\tbeta\tcoder\tInfinity\tkeep\tInvalid score',
        '2026-01-01T00:00:00Z\t3\tbeta\tcoder\t10.0\tunknown\tInvalid status',
        '2026-01-01T00:00:00Z\t4\tbeta\tsystem\t0.0\tskip\t',
        '',
      ].join('\n');
      const path = join(dir, '.toryo', 'results.tsv');
      writeFileSync(path, ledger);
      for (const command of ['status', 'history', 'export']) {
        const result = spawnSync(process.execPath, [cli, command], {cwd: dir, encoding: 'utf8', timeout: 10000});
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).not.toMatch(/NaN|Infinity|999|unknown/);
        if (command === 'status') expect(result.stdout).toContain('Scores: min 8.0 / avg 8.0 / max 8.0');
        else if (command === 'history') expect(result.stdout).toContain('cycles: 2');
        else {
          expect(result.stdout).toContain('Exported 2 results');
          expect(readFileSync(join(dir, 'toryo-report.md'), 'utf8')).toContain('| 4 | beta | system | 0.0 | skip |');
        }
      }
      expect(readFileSync(path, 'utf8')).toBe(ledger);
    } finally {
      rmSync(dir, {recursive: true, force: true});
    }
  });

  it('reports existing history but fails explicitly on a damaged snapshot', () => {
    const dir = mkdtempSync(join(tmpdir(), 'toryo-status-'));
    try {
      writeFileSync(join(dir, 'toryo.config.json'), JSON.stringify({
        agents: { coder: { adapter: 'codex', strengths: ['code'], timeout: 10 } },
        tasks: [{id: 'alpha', name: 'Alpha', description: 'Synthetic task'}],
        ratchet: {maxRetries: 0, gitStrategy: 'none'},
        outputDir: '.toryo',
      }));
      mkdirSync(join(dir, '.toryo'));
      const path = join(dir, '.toryo', 'metrics.json');
      writeFileSync(path, JSON.stringify({cyclesCompleted: 15, totalTasks: 12, successRate: 0.75, agents: {}}));
      const status = () => spawnSync(process.execPath, [cli, 'status'], {cwd: dir, encoding: 'utf8', timeout: 10000});
      const valid = status();
      expect(valid.status, valid.stderr).toBe(0);
      expect(valid.stdout).toContain('Cycles: 15');
      expect(valid.stdout).toContain('Success rate: 75.0%');

      const damaged = '{"cyclesCompleted":15,"totalTasks":';
      writeFileSync(path, damaged);
      const invalid = status();
      expect(invalid.status).toBe(1);
      expect(invalid.stderr).toContain('Invalid metrics store');
      expect(invalid.stdout).not.toContain('Cycles: 0');
      expect(readFileSync(path, 'utf8')).toBe(damaged);
    } finally {
      rmSync(dir, {recursive: true, force: true});
    }
  });
});
