import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const minimal = { agents: { coder: { adapter: 'codex', strengths: ['code'] } }, tasks: [] };

function withProject(config: object, outputDir: string, test: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'toryo-config-defaults-'));
  try {
    writeFileSync(join(dir, 'config.json'), JSON.stringify(config));
    mkdirSync(join(dir, outputDir));
    writeFileSync(join(dir, outputDir, 'metrics.json'), JSON.stringify({
      cyclesCompleted: 15, totalTasks: 12, successRate: 0.75, agents: {},
    }));
    writeFileSync(join(dir, outputDir, 'results.tsv'), [
      'timestamp\tcycle\ttask\tagent\tscore\tstatus\tdescription',
      '2026-01-01T00:00:00Z\t15\talpha\tcoder\t8.0\tkeep\tSynthetic review',
      '',
    ].join('\n'));
    // A one-shot stand-in for the dashboard server records the selected directory;
    // no port, network connection, provider, or actual service is needed.
    const serverDir = join(dir, 'packages', 'dashboard', 'dist');
    mkdirSync(serverDir, { recursive: true });
    writeFileSync(join(serverDir, 'server.js'), 'console.log("Dashboard target: " + process.env.TORYO_OUTPUT_DIR); console.log("Dashboard config: " + process.env.TORYO_CONFIG_FILE); console.log("Dashboard specs: " + process.env.TORYO_SPECS_DIR);\n');
    test(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function command(dir: string, name: string) {
  return spawnSync(process.execPath, [cli, name, '--config', 'config.json'], {
    cwd: dir, encoding: 'utf8', timeout: 10000,
  });
}

describe('CLI reporting and dashboard share the run and preflight config defaults', () => {
  it.each(['status', 'history', 'export', 'dashboard'])('uses default outputDir for %s', (name) => {
    withProject(minimal, '.toryo', dir => {
      const result = command(dir, name);
      expect(result.status, result.stdout + result.stderr).toBe(0);
      if (name === 'status') {
        expect(result.stdout).toContain('Cycles: 15');
        expect(result.stdout).toContain('Cycle 15: alpha');
      } else if (name === 'history') {
        expect(result.stdout).toContain('Score History');
        expect(result.stdout).toMatch(/ 6\x1b\[0m │[^\n]*← threshold/);
        expect(result.stdout).toContain('avg: 8.0/10');
      } else if (name === 'export') {
        expect(result.stdout).toContain('Exported 1 results');
        expect(readFileSync(join(dir, 'toryo-report.md'), 'utf8')).toContain('| 15 | alpha | coder | 8.0 | keep |');
      } else {
        expect(result.stdout).toContain(`Dashboard target: ${join(dir, '.toryo')}`);
      }
    });
  });

  it.each(['status', 'history', 'export', 'dashboard'])('keeps the explicit directory for %s and defaults a missing ratchet threshold', (name) => {
    withProject({ ...minimal, outputDir: 'custom-output', ratchet: { maxRetries: 2 } }, 'custom-output', dir => {
      const result = command(dir, name);
      expect(result.status, result.stdout + result.stderr).toBe(0);
      if (name === 'status') expect(result.stdout).toContain('Cycles: 15');
      else if (name === 'history') expect(result.stdout).toMatch(/ 6\x1b\[0m │[^\n]*← threshold/);
      else if (name === 'export') expect(result.stdout).toContain('Exported 1 results');
      else expect(result.stdout).toContain(`Dashboard target: ${join(dir, 'custom-output')}`);
      expect(existsSync(join(dir, '.toryo'))).toBe(false);
    });
  });

  it('routes dashboard configuration and spec editing to the selected project files', () => {
    withProject({ ...minimal, tasks: 'custom specs', outputDir: 'custom-output' }, 'custom-output', dir => {
      // Simulate the default config and inherited environment pointing at another project.
      writeFileSync(join(dir, 'toryo.config.json'), JSON.stringify(minimal));
      const result = spawnSync(process.execPath, [cli, 'dashboard', '-c', 'config.json'], {
        cwd: dir, encoding: 'utf8', timeout: 10000,
        env: { ...process.env, TORYO_CONFIG_FILE: 'wrong.json', TORYO_SPECS_DIR: 'wrong-specs' },
      });
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain(`Dashboard target: ${join(dir, 'custom-output')}`);
      expect(result.stdout).toContain(`Dashboard config: ${join(dir, 'config.json')}`);
      expect(result.stdout).toContain(`Dashboard specs: ${join(dir, 'custom specs')}`);
    });
  });

  it.each(['status', 'history', 'export', 'dashboard'])('rejects malformed config before %s acts on it', (name) => {
    // Valid explicit outputDir, but malformed ratchet: old reporting commands
    // could bypass validation and inspect history or start the dashboard.
    withProject({ ...minimal, outputDir: '.toryo', ratchet: { threshold: 'six' } }, '.toryo', dir => {
      const result = command(dir, name);
      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(result.stderr).toContain('Invalid config:');
      expect(result.stderr).toContain('ratchet.threshold:');
      expect(result.stdout).not.toContain('Cycle 15: alpha');
      expect(result.stdout).not.toContain('Dashboard target:');
      expect(existsSync(join(dir, 'toryo-report.md'))).toBe(false);
    });
  });
});
