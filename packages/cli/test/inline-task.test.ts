import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url));

describe.skipIf(process.platform === 'win32')('CLI inline task execution', () => {
  it.each([[1, 'coder'], [2, 'coder'], [2, 'constructor']] as const)('executes %i inline cycle(s) with agent %s through the CLI', (cycles, agentId) => {
    const dir = mkdtempSync(join(tmpdir(), 'toryo-inline-task-'));
    try {
      const bin = join(dir, 'bin');
      const marker = join(dir, 'mock-calls.jsonl');
      mkdirSync(bin);
      mkdirSync(join(dir, 'src', '(private)', '[account]'), { recursive: true });
      writeFileSync(join(dir, 'src', '(private)', '[account]', 'details.ts'), 'export const fictional = "excluded fixture";');
      writeFileSync(join(dir, 'src', 'main.ts'), 'export const included = true;');
      // Never call a real provider; the fixture supplies a structured review
      // referencing only the evidence generated in this temporary directory.
      writeFileSync(join(bin, 'codex'), `#!/usr/bin/env node
const fs = require('node:fs');
const prompt = fs.readFileSync(0, 'utf8');
const marker = '## Captured review evidence (JSON)\\n';
const index = prompt.lastIndexOf(marker);
fs.appendFileSync(process.env.TEST_CALLS, JSON.stringify({ prompt, review: index !== -1, time: Date.now() }) + '\\n');
if (index === -1) {
  console.log('Mock work');
} else {
  const evidence = JSON.parse(prompt.slice(index + marker.length));
  console.log(JSON.stringify({ score: 8, verdict: 'pass', feedback: 'Mock review', evidenceRefs: [evidence.patch.id, ...evidence.checks.map(c => c.id)] }));
}
`, { mode: 0o755 });
      writeFileSync(join(dir, 'toryo.config.json'), JSON.stringify({
        agents: { [agentId]: { adapter: 'codex', strengths: ['code', 'review'], timeout: 10 } },
        tasks: [{ id: 'short', name: 'Short', description: 'Synthetic task' }],
        ratchet: { maxRetries: 0, gitStrategy: 'none' },
        delayBetweenCycles: 1,
        context: { projectDir: 'src', exclude: ['(private)/**'] },
      }));
      const result = spawnSync(process.execPath, [cli, 'run', '--cycles', String(cycles)], {
        cwd: dir,
        env: { ...process.env, PATH: bin + delimiter + process.env.PATH, TEST_CALLS: marker },
        encoding: 'utf8',
        timeout: 10000,
      });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain('KEEP (8/10)');
      const calls = readFileSync(marker, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      expect(calls).toHaveLength(4 * cycles);
      expect(calls.map(call => call.review)).toEqual(Array.from({ length: cycles }, () => [false, false, false, true]).flat());
      if (cycles === 2) expect(calls[4].time - calls[3].time).toBeGreaterThanOrEqual(1000);
      expect(calls.slice(0, 3).every(call => call.prompt.includes('Synthetic task'))).toBe(true);
      expect(calls.some(call => call.prompt.includes('included = true'))).toBe(true);
      expect(calls.every(call => !call.prompt.includes('excluded fixture'))).toBe(true);
      expect(calls.every(call => !call.prompt.includes('details.ts'))).toBe(true);
      const reviewDir = join(dir, '.toryo', 'reviews');
      const reports = readdirSync(reviewDir);
      expect(reports).toHaveLength(cycles);
      const report = JSON.parse(readFileSync(join(reviewDir, reports[0]), 'utf8'));
      expect(report.task).toBe('short');
      expect(report.review).toMatchObject({ score: 8, verdict: 'pass' });
      const metrics = JSON.parse(readFileSync(join(dir, '.toryo', 'metrics.json'), 'utf8'));
      expect(metrics.agents[agentId].tasksCompleted).toBe(cycles);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15000);
});
