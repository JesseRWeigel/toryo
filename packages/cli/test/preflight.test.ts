import { existsSync, mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url));

function check(config: object) {
  const dir = mkdtempSync(join(tmpdir(), 'toryo-preflight-'));
  try {
    // Only the adapter availability probe runs; no real agent is launched.
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const probeMarker = join(dir, 'adapter-probed');
    writeFileSync(join(bin, 'which'), '#!/bin/sh\nprintf probed > "$TEST_PROBE_MARKER"\nexit 0\n', { mode: 0o755 });
    writeFileSync(join(bin, 'codex'), '#!/bin/sh\nexit 99\n', { mode: 0o755 });
    const configPath = join(dir, 'config.json');
    writeFileSync(configPath, JSON.stringify(config));
    const result = spawnSync(process.execPath, [cli, 'check', '--config', configPath], {
      cwd: dir,
      env: { ...process.env, PATH: bin + delimiter + process.env.PATH, TEST_PROBE_MARKER: probeMarker },
      encoding: 'utf8',
    });
    return { status: result.status, output: result.stdout + result.stderr, probed: existsSync(probeMarker) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const minimal = { agents: { coder: { adapter: 'codex', strengths: ['code'] } }, tasks: [] };

// Adapter availability currently uses the Unix 'which' executable.
describe.skipIf(process.platform === 'win32')('CLI preflight', () => {
  it('uses schema defaults for a minimal valid config', () => {
    const result = check(minimal);
    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain('Output: .toryo (will be created)');
    expect(result.output).toContain('Ratchet: threshold 6/10, 1 retries, commit-revert');
    expect(result.output).toContain('Delegation: trust 0.5, window 50');
  });

  it('keeps explicit values and defaults only missing nested fields', () => {
    const result = check({ ...minimal, outputDir: 'results', ratchet: { threshold: 8 }, delegation: { initialTrust: 0.7 } });
    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain('Output: results (will be created)');
    expect(result.output).toContain('Ratchet: threshold 8/10, 1 retries, commit-revert');
    expect(result.output).toContain('Delegation: trust 0.7, window 50');
  });

  it('accepts inline shorthand and rejects malformed fields before adapter probing', () => {
    const task = { id: 'test', name: 'Test', description: 'Task' };
    const valid = check({ ...minimal, tasks: [task] });
    expect(valid.status, valid.output).toBe(0);
    expect(valid.output).toContain('1 inline task(s)');
    const invalid = check({ ...minimal, tasks: [task, { ...task, acceptanceCriteria: 'wrong' }] });
    expect(invalid.status, invalid.output).toBe(1);
    expect(invalid.output).toContain('tasks.1.acceptanceCriteria:');
    expect(invalid.probed).toBe(false);
  });

  it('reports invalid config before inspecting adapters or defaults', () => {
    const result = check({ ...minimal, agents: { coder: { adapter: 'bad-adapter', strengths: ['code'] } } });
    expect(result.status).toBe(1);
    expect(result.output).toContain('Config: INVALID');
    expect(result.output).toContain('Unknown adapter "bad-adapter"');
    expect(result.output).not.toContain('Ratchet:');
  });
});
