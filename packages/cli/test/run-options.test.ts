import { existsSync, mkdtempSync, writeFileSync, rmSync, mkdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url));

function run(args: string[], withConfig = true, transformConfig = (config: Record<string, unknown>) => config, spec?: string, extraSpecEntries = false) {
  const dir = mkdtempSync(join(tmpdir(), 'toryo-run-options-'));
  try {
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const marker = join(dir, 'agent-called');
    const probeMarker = join(dir, 'adapter-probed');
    // No real agent should ever be launched by these cases.
    writeFileSync(join(bin, 'codex'), '#!/bin/sh\nprintf called > "$TEST_AGENT_MARKER"\nexit 99\n', { mode: 0o755 });
    writeFileSync(join(bin, 'which'), '#!/bin/sh\nprintf probed > "$TEST_PROBE_MARKER"\nexit 0\n', { mode: 0o755 });
    if (spec !== undefined) {
      mkdirSync(join(dir, 'specs'));
      writeFileSync(join(dir, 'specs', 'win-task.md'), spec);
      if (extraSpecEntries) {
        mkdirSync(join(dir, 'specs', 'notes.md'));
        symlinkSync('win-task.md', join(dir, 'specs', 'linked.md'));
        symlinkSync('missing.md', join(dir, 'specs', 'dangling.md'));
      }
    }
    if (withConfig) {
      const config = {
        agents: { coder: { adapter: 'codex', strengths: ['code'], timeout: 30 } },
        tasks: [
          { id: 'alpha', name: 'Alpha', description: 'Alpha task', phases: [{ phase: 'execute', agent: 'coder' }] },
          { id: 'beta', name: 'Beta', description: 'Beta task', phases: [{ phase: 'execute', agent: 'coder' }] },
        ],
        ratchet: { threshold: 6, maxRetries: 0, gitStrategy: 'none' },
        outputDir: '.toryo',
      };
      writeFileSync(join(dir, 'toryo.config.json'), JSON.stringify(transformConfig(config)));
      writeFileSync(join(dir, 'other config.json'), JSON.stringify(transformConfig(config)));
    }
    const result = spawnSync(process.execPath, [cli, 'run', ...args], {
      cwd: dir,
      env: { ...process.env, PATH: bin + delimiter + process.env.PATH, TEST_AGENT_MARKER: marker, TEST_PROBE_MARKER: probeMarker },
      encoding: 'utf8',
      timeout: 5000,
    });
    expect(result.error).toBeUndefined();
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(join(dir, '.toryo'))).toBe(false);
    return { status: result.status, output: result.stdout + result.stderr, probed: existsSync(probeMarker) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe.skipIf(process.platform === 'win32')('CLI run option validation', () => {
  it.each([
    ['missing value', ['--cycles']],
    ['flag instead of value', ['--cycles', '--task', 'alpha']],
    ['zero', ['--cycles', '0']],
    ['negative', ['--cycles', '-1']],
    ['non-number', ['--cycles', 'abc']],
    ['fraction', ['-n', '2.5']],
    ['suffix', ['-n', '2oops']],
    ['scientific notation', ['-n', '1e3']],
    ['unsafe integer', ['-n', '9007199254740992']],
  ] as [string, string[]][])('rejects %s cycles', (_label, args) => {
    const result = run(['--dry-run', ...args]);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('--cycles');
    expect(result.output).not.toContain('[dry-run] Would execute');
    expect(result.probed).toBe(false);
  });

  it.each([
    ['missing task value', ['--task'], '--task'],
    ['blank task', ['-t', ''], '--task'],
    ['whitespace task', ['--task', '  '], '--task'],
    ['missing config value', ['--config'], '--config'],
    ['blank config', ['-c', ''], '--config'],
    ['unknown flag', ['--dry-rnu'], '--dry-rnu'],
    ['unexpected positional', ['alpha'], 'alpha'],
    ['duplicate cycle aliases', ['-n', '1', '--cycles', '2'], '--cycles'],
    ['duplicate task aliases', ['--task', 'alpha', '-t', 'beta'], '--task'],
  ] as [string, string[], string][])('rejects %s', (_label, args, option) => {
    const result = run(['--dry-run', ...args]);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(option);
    expect(result.output).not.toContain('[dry-run] Would execute');
    expect(result.probed).toBe(false);
  });

  it('rejects a typo without a config before loading it', () => {
    const result = run(['--dry-rnu'], false);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('--dry-rnu');
    expect(result.output).not.toContain('Config file not found');
    expect(result.probed).toBe(false);
  });

  it('shows help without requiring a config', () => {
    const result = run(['--help'], false);
    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain('Usage:');
    expect(result.probed).toBe(false);
  });

  it('preserves omitted limit and all tasks in dry run', () => {
    const result = run(['--dry-run']);
    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain('Max cycles: ∞');
    expect(result.output).toContain('Tasks: alpha, beta');
    expect(result.probed).toBe(true);
  });

  it('preserves short aliases, path with spaces, substring task selection and cycle cap', () => {
    const result = run(['-c', 'other config.json', '-n', '3', '-t', 'alp', '--dry-run']);
    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain('Max cycles: 3');
    expect(result.output).toContain('Tasks: alpha');
    expect(result.output).not.toContain('beta');
  });

  it('keeps valid long options and a strict positive cycle cap', () => {
    const result = run(['--config', 'other config.json', '--cycles', '1', '--task', 'beta', '--dry-run', '--verbose']);
    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain('Max cycles: 1');
    expect(result.output).toContain('Tasks: beta');
    expect(result.output).not.toContain('alpha');
  });

  it('runs a minimal check-valid config using canonical defaults', () => {
    const result = run(['--dry-run'], true, ({ agents, tasks }) => ({ agents, tasks }));
    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain('Ratchet threshold: 6/10');
    expect(result.output).toContain('Tasks: alpha, beta');
  });

  it('rejects invalid ratchet values before probing or starting adapters', () => {
    const result = run(['--cycles', '1', '--dry-run'], true, config => ({ ...config, ratchet: { threshold: 11 } }));
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('ratchet.threshold');
    expect(result.probed).toBe(false);
  });

  it('rejects unknown adapter names before probing any configured adapter', () => {
    const result = run(['--dry-run'], true, config => ({ ...config, agents: { ...(config.agents as object), bad: { adapter: 'typo', strengths: ['code'] } } }));
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('agents.bad.adapter');
    expect(result.probed).toBe(false);
  });

  it('preserves explicit task phase assignments from Windows markdown in dry run', () => {
    const result = run(['--dry-run'], true, config => ({ ...config, tasks: 'specs' }),
      '\uFEFF---\r\nname: Windows\r\nphases:\r\n  execute: coder\r\n---\r\nBody');
    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain('win-task: plan(auto) → research(auto) → execute(coder) → review(auto)');
    expect(result.probed).toBe(true);
  });

  it('dry-runs inline task shorthand with the same phase defaults as Markdown', () => {
    const inline = run(['--dry-run'], true, config => ({ ...config, tasks: [{ id: 'win-task', name: 'Win task', description: 'Ordinary task' }] }));
    const markdown = run(['--dry-run'], true, config => ({ ...config, tasks: 'specs' }), 'Ordinary task');
    expect(inline.status, inline.output).toBe(0);
    expect(markdown.status, markdown.output).toBe(0);
    for (const result of [inline, markdown]) {
      expect(result.output).toContain('win-task: plan(auto) → research(auto) → execute(auto) → review(auto)');
    }
  });

  it('shows configured custom execution order, auto assignment and parallel work', () => {
    const result = run(['--dry-run'], true, config => ({
      ...config, phases: ['discover', 'prototype', 'audit'],
      agents: { ...(config.agents as object), reviewer: { adapter: 'codex', strengths: ['review'] } },
      tasks: [{
        id: 'custom', name: 'Custom', description: 'Custom task',
        phases: [
          { phase: 'audit', agent: 'coder' },
          { phase: 'prototype', agent: 'coder', parallel: { agents: ['coder', 'reviewer'], merge: 'best' } },
        ],
      }],
    }));
    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain('custom: discover(auto) → prototype(parallel: coder, reviewer; merge: best) → audit(coder)');
  });

  it('reports malformed inline field before probing adapters', () => {
    const result = run(['--dry-run'], true, config => ({
      ...config, tasks: [{ id: 'broken', name: 'Broken', description: 'Task', acceptanceCriteria: 'not an array' }],
    }));
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('tasks.0.acceptanceCriteria:');
    expect(result.probed).toBe(false);
  });

  it('plans only regular markdown specs in a mixed directory', () => {
    const result = run(['--dry-run'], true, config => ({ ...config, tasks: 'specs' }), 'Ordinary task', true);
    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain('Tasks: win-task');
    expect(result.output).not.toContain('linked');
    expect(result.output).not.toContain('dangling');
    expect(result.output).not.toContain('notes');
  });

  it('rejects a malformed selected phase rather than silently delegating', () => {
    const result = run(['--dry-run', '--task', 'win-task'], true, config => ({ ...config, tasks: 'specs' }),
      '---\nphases:\n  execute: true\n---\nBody');
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('No task matching');
    expect(result.output).not.toContain('[dry-run] Would execute');
  });

  it('does not schedule a task whose frontmatter was never closed', () => {
    const result = run(['--dry-run', '--task', 'win-task'], true, config => ({ ...config, tasks: 'specs' }),
      '---\nphases:\n  execute: coder\nTask body');
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('No task matching');
    expect(result.output).not.toContain('[dry-run] Would execute');
  });

  it('still fails an unmatched task rather than running all tasks', () => {
    const result = run(['--task', 'not-found', '--dry-run']);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('No task matching');
  });
});
