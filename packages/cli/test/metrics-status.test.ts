import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url));

describe('CLI metrics status', () => {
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
