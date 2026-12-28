import { describe, expect, it } from 'vitest';
import { CliAdapter } from '../base.js';

class FixtureAdapter extends CliAdapter {
  name = 'fixture';
  constructor(private script: string) { super(); }
  buildCommand() {
    return { command: process.execPath, args: ['-e', this.script], useStdin: true };
  }
  parseOutput(stdout: string) { return stdout.trim(); }
  async isAvailable() { return true; }
}

describe('stdin CLI transport', () => {
  it('reports an early successful child exit as infrastructure failure if prompt delivery fails', async () => {
    const adapter = new FixtureAdapter('console.log("not a review");process.exit(0)');
    const result = await adapter.send({ agentId: 'fixture', prompt: 'x'.repeat(4 * 1024 * 1024), timeout: 3 });
    expect(result.infraFailure).toBe(true);
    expect(result.error).toMatch(/stdin|prompt/i);
  });

  it.skipIf(process.platform === 'win32')('enforces a timeout even when the CLI ignores SIGTERM', async () => {
    // The fixture exits on its own as a safety net if the timeout is broken.
    const adapter = new FixtureAdapter(`
      process.on('SIGTERM', () => {});
      process.stdin.resume();
      process.stdout.write('started');
      setTimeout(() => process.exit(0), 3500);
    `);
    const started = Date.now();
    const result = await adapter.send({ agentId: 'fixture', prompt: 'test', timeout: 0.5 });
    expect(result.infraFailure).toBe(true);
    expect(result.error).toBe('Timeout exceeded');
    expect(result.output).toBe('started');
    expect(Date.now() - started).toBeLessThan(2800);
  });

  it.skipIf(process.platform === 'win32')('retains graceful shutdown output but still reports a timeout', async () => {
    const adapter = new FixtureAdapter(`
      process.on('SIGTERM', () => {
        process.stdout.write('cleanup', () => process.exit(0));
      });
      process.stdin.resume();
      setTimeout(() => process.exit(0), 3500);
    `);
    const result = await adapter.send({ agentId: 'fixture', prompt: 'test', timeout: 0.5 });
    expect(result.infraFailure).toBe(true);
    expect(result.error).toBe('Timeout exceeded');
    expect(result.output).toBe('cleanup');
  });

  it('continues to deliver full prompts including the autonomy prefix', async () => {
    const adapter = new FixtureAdapter('let input="";process.stdin.setEncoding("utf8");process.stdin.on("data",chunk=>input+=chunk);process.stdin.on("end",()=>console.log(input.length))');
    const result = await adapter.send({ agentId: 'fixture', prompt: 'x'.repeat(4 * 1024 * 1024), autonomyPrefix: 'prefix', timeout: 3 });
    expect(result.infraFailure).toBe(false);
    expect(result.output).toBe(String(4 * 1024 * 1024 + 8));
  });
});
