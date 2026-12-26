import { existsSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const config = 'toryo.config.json';
const spec = 'specs/01-write-tests.md';

function fixture(fn: (dir: string, run: () => { status: number | null; output: string }) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'toryo-init-'));
  try {
    const preload = join(dir, 'offline.mjs');
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(preload, 'globalThis.fetch = async () => { throw new Error("offline test"); };');
    fn(dir, () => {
      const result = spawnSync(process.execPath, ['--import', preload, cli, 'init'], {
        cwd: dir, env: { ...process.env, PATH: bin }, encoding: 'utf8', timeout: 5000,
      });
      expect(result.error).toBeUndefined();
      return { status: result.status, output: result.stdout + result.stderr };
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe.skipIf(process.platform === 'win32')('CLI init preserves project files', () => {
  it('creates defaults once and refuses to replace custom files', () => fixture((dir, run) => {
    expect(run().status).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, config), 'utf8')).name).toBe('my-project');
    expect(readFileSync(join(dir, spec), 'utf8')).toContain('Write Unit Tests');
    const userConfig = '{"name":"custom"}\n';
    const userSpec = '# Customized task\n';
    writeFileSync(join(dir, config), userConfig);
    writeFileSync(join(dir, spec), userSpec);
    const result = run();
    expect(result.status).toBe(1);
    expect(result.output).toContain(config);
    expect(readFileSync(join(dir, config), 'utf8')).toBe(userConfig);
    expect(readFileSync(join(dir, spec), 'utf8')).toBe(userSpec);
  }));

  it.each([[config, spec], [spec, config]])('preserves existing %s and does not create %s', (existing, missing) => fixture((dir, run) => {
    mkdirSync(join(dir, 'specs'));
    const bytes = '# user-owned content\n';
    writeFileSync(join(dir, existing), bytes);
    const result = run();
    expect(result.status).toBe(1);
    expect(result.output).toContain(existing);
    expect(readFileSync(join(dir, existing), 'utf8')).toBe(bytes);
    expect(existsSync(join(dir, missing))).toBe(false);
  }));

  it('does not follow a dangling configuration symlink', () => fixture((dir, run) => {
    symlinkSync(join(dir, 'missing.json'), join(dir, config));
    const result = run();
    expect(result.status).toBe(1);
    expect(result.output).toContain(config);
    expect(lstatSync(join(dir, config)).isSymbolicLink()).toBe(true);
    expect(existsSync(join(dir, 'missing.json'))).toBe(false);
    expect(existsSync(join(dir, spec))).toBe(false);
  }));

  it('preserves unrelated specs during a fresh initialization', () => fixture((dir, run) => {
    mkdirSync(join(dir, 'specs'));
    const unrelated = join(dir, 'specs/custom.md');
    writeFileSync(unrelated, '# unrelated\n');
    expect(run().status).toBe(0);
    expect(readFileSync(unrelated, 'utf8')).toBe('# unrelated\n');
    expect(existsSync(join(dir, config))).toBe(true);
    expect(existsSync(join(dir, spec))).toBe(true);
  }));
});
