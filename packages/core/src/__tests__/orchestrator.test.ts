import { structuredReview } from './review-fixture.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdir, rm, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createOrchestrator } from '../orchestrator.js';
import type { ToryoConfig, AgentAdapter, AdapterSendOptions, AdapterResponse, TaskSpec, ToryoEvent } from '../types.js';

const TEST_DIR = join(import.meta.dirname ?? __dirname, '../../.test-orchestrator');
const OUTPUT_DIR = join(TEST_DIR, '.toryo');

/** Mock adapter that returns configurable responses */
function createMockAdapter(responses: Record<string, string> = {}): AgentAdapter {
  let callCount = 0;
  return {
    name: 'mock',
    async send(): Promise<AdapterResponse> {
      callCount++;
      const key = `call-${callCount}`;
      const output = responses[key] ?? responses['default'] ?? 'Mock output';
      return { output, durationMs: 10, infraFailure: false };
    },
    async isAvailable() { return true; },
  };
}

/** Mock adapter that returns a proper review score */
function createScoringAdapter(score: number): AgentAdapter {
  return {
    name: 'mock-scorer',
    async send(options: AdapterSendOptions): Promise<AdapterResponse> {
      return {
        output: structuredReview(options.prompt, score),
        durationMs: 10,
        infraFailure: false,
      };
    },
    async isAvailable() { return true; },
  };
}

function makeConfig(overrides: Partial<ToryoConfig> = {}): ToryoConfig {
  return {
    agents: {
      worker: { adapter: 'mock', strengths: ['code', 'plan', 'research'], timeout: 30 },
      reviewer: { adapter: 'mock-scorer', strengths: ['review', 'scoring', 'quality'], timeout: 30 },
    },
    tasks: [],
    ratchet: { threshold: 6.0, maxRetries: 0, gitStrategy: 'none' },
    delegation: {
      initialTrust: 0.5,
      scoreWindow: 50,
      levels: {
        supervised: { trustRange: [0, 0.6] },
        guided: { trustRange: [0.6, 0.8] },
        autonomous: { trustRange: [0.8, 1.0] },
      },
    },
    outputDir: OUTPUT_DIR,
    ...overrides,
  };
}

const TASK: TaskSpec = {
  id: 'test-task',
  name: 'Test Task',
  description: 'A test task for the orchestrator.',
  acceptanceCriteria: ['Must produce output'],
  phases: [
    { phase: 'plan', agent: 'worker' },
    { phase: 'execute', agent: 'worker' },
    { phase: 'review', agent: 'reviewer' },
  ],
};

beforeEach(async () => {
  await mkdir(OUTPUT_DIR, { recursive: true });
});

afterEach(async () => {
  await rm(TEST_DIR, { recursive: true, force: true });
});

describe('createOrchestrator', () => {
  it('does not start agents if their persisted trust metrics are damaged', async () => {
    const path = join(OUTPUT_DIR, 'metrics.json');
    const damaged = '{"cyclesCompleted":100,"totalTasks":';
    await writeFile(path, damaged);
    const worker = createMockAdapter();
    const send = vi.spyOn(worker, 'send');
    await expect(createOrchestrator({
      config: makeConfig(), adapters: {mock: worker, 'mock-scorer': createScoringAdapter(8)}, cwd: TEST_DIR,
    })).rejects.toThrow(/Invalid metrics store/);
    expect(send).not.toHaveBeenCalled();
    expect(await readFile(path, 'utf-8')).toBe(damaged);
  });

  it.each(['constructor', 'toString', '__proto__'])('tracks configured agent %s as a literal identity across runs', async (id) => {
    const config = makeConfig();
    config.agents = { [id]: config.agents.worker, reviewer: config.agents.reviewer };
    const adapters = { mock: createMockAdapter(), 'mock-scorer': createScoringAdapter(8) };
    const task = {...TASK, phases: TASK.phases.map(p => p.agent === 'worker' ? {...p, agent: id} : p)};
    const runner = await createOrchestrator({config, adapters, cwd: TEST_DIR});
    expect(runner.getAgentStates()[id].tasksCompleted).toBe(0);
    expect((await runner.run([task], 1, 1))[0].verdict).toBe('keep');
    const resumed = await createOrchestrator({config, adapters, cwd: TEST_DIR});
    expect(resumed.getAgentStates()[id].tasksCompleted).toBe(1);
    expect((await resumed.run([task], 2, 1))[0].verdict).toBe('keep');
    const metrics = JSON.parse(await readFile(join(OUTPUT_DIR, 'metrics.json'), 'utf-8'));
    expect(metrics.agents[id].tasksCompleted).toBe(2);
  });

  it('runs a single cycle with keep verdict', async () => {
    const config = makeConfig();
    const orchestrator = await createOrchestrator({
      config,
      adapters: { mock: createMockAdapter(), 'mock-scorer': createScoringAdapter(8) },
      cwd: TEST_DIR,
    });

    const results = await orchestrator.run([TASK], 1, 1);
    expect(results).toHaveLength(1);
    expect(results[0].verdict).toBe('keep');
    expect(results[0].finalScore).toBe(8);
    expect(results[0].task).toBe('test-task');
  });

  it('does not schedule a pause after the final requested cycle', async () => {
    const orchestrator = await createOrchestrator({
      config: makeConfig({ delayBetweenCycles: 0.25 }),
      adapters: { mock: createMockAdapter(), 'mock-scorer': createScoringAdapter(8) },
      cwd: TEST_DIR,
    });
    const timer = vi.spyOn(globalThis, 'setTimeout');
    try {
      expect(await orchestrator.run([TASK], 1, 1)).toHaveLength(1);
      expect(timer.mock.calls.filter(call => call[1] === 250)).toHaveLength(0);
    } finally {
      timer.mockRestore();
    }
  });

  it('interrupts an active inter-cycle pause on stop and does not dispatch another cycle', async () => {
    const orchestrator = await createOrchestrator({
      config: makeConfig({ delayBetweenCycles: 0.25 }),
      adapters: { mock: createMockAdapter(), 'mock-scorer': createScoringAdapter(8) },
      cwd: TEST_DIR,
    });
    const timer = vi.spyOn(globalThis, 'setTimeout');
    const clear = vi.spyOn(globalThis, 'clearTimeout');
    try {
      let settled = false;
      const run = orchestrator.run([TASK], 1, 3).finally(() => { settled = true; });
      // Wait for the actual delay to be queued, not just cycle:complete:
      // the cycle still persists its knowledge after that event.
      while (!settled && !timer.mock.calls.some(call => call[1] === 250)) {
        await new Promise(resolve => setImmediate(resolve));
      }
      const index = timer.mock.calls.findIndex(call => call[1] === 250);
      expect(index).toBeGreaterThanOrEqual(0);
      const handle = timer.mock.results[index].value;
      orchestrator.stop();
      expect(await run).toHaveLength(1);
      expect(clear.mock.calls.some(call => call[0] === handle)).toBe(true);
      expect(orchestrator.getMetrics().cyclesCompleted).toBe(1);
    } finally {
      timer.mockRestore();
      clear.mockRestore();
    }
    expect(await orchestrator.run([TASK], 2, 1)).toHaveLength(1);
  });

  it('applies the configured pause after a recorded infrastructure failure', async () => {
    let calls = 0;
    const worker = createMockAdapter();
    let pauseCountAtSecondCycle = -1;
    const timer = vi.spyOn(globalThis, 'setTimeout');
    const orchestrator = await createOrchestrator({
      config: makeConfig({ delayBetweenCycles: 0.25 }),
      adapters: {
        mock: {
          ...worker,
          async send(options) {
            if (++calls === 1) return { output: '', error: 'Timeout exceeded', durationMs: 1, infraFailure: true };
            return worker.send(options);
          },
        },
        'mock-scorer': createScoringAdapter(8),
      },
      cwd: TEST_DIR,
      onEvent(event) {
        if (event.type === 'cycle:start' && event.cycle === 2) {
          pauseCountAtSecondCycle = timer.mock.calls.filter(call => call[1] === 250).length;
        }
      },
    });
    try {
      const result = await orchestrator.run([TASK], 1, 2);
      expect(result.map(cycle => cycle.cycleNumber)).toEqual([2]);
      expect(pauseCountAtSecondCycle).toBe(1);
      expect(timer.mock.calls.filter(call => call[1] === 250)).toHaveLength(1);
      expect(await readFile(join(OUTPUT_DIR, 'results.tsv'), 'utf8')).toContain('Infrastructure failure');
    } finally {
      timer.mockRestore();
    }
  });

  it('rejects invalid run bounds and empty queues before dispatch or persistence', async () => {
    let calls = 0;
    const events: ToryoEvent[] = [];
    const worker = createMockAdapter();
    const scorer = createScoringAdapter(8);
    const countAdapter = (adapter: AgentAdapter): AgentAdapter => ({
      ...adapter,
      async send(options) {
        calls++;
        return adapter.send(options);
      },
    });
    const orchestrator = await createOrchestrator({
      config: makeConfig(),
      adapters: { mock: countAdapter(worker), 'mock-scorer': countAdapter(scorer) },
      cwd: TEST_DIR,
      onEvent: (event) => {
        events.push(event);
        // Bound the regression on older versions, where zero/NaN/Infinity
        // were treated as unlimited. Real agents must never be dispatched.
        if (event.type === 'cycle:complete') orchestrator.stop();
      },
    });
    const signalListeners = ['SIGINT', 'SIGTERM'].map(signal => process.listenerCount(signal));
    const initialMetrics = structuredClone(orchestrator.getMetrics());

    for (const limit of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(orchestrator.run([TASK], 1, limit)).rejects.toThrow('maxCycles must be a positive safe integer');
    }
    for (const start of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(orchestrator.run([TASK], start, 1)).rejects.toThrow('startCycle must be a positive safe integer');
      await expect(orchestrator.runCycle(start, TASK)).rejects.toThrow('cycleNum must be a positive safe integer');
    }
    await expect(orchestrator.run([], 1, 1)).rejects.toThrow('At least one task is required');
    await expect(orchestrator.run([TASK], Number.MAX_SAFE_INTEGER, 2))
      .rejects.toThrow('Cycle range exceeds Number.MAX_SAFE_INTEGER');

    expect(calls).toBe(0);
    expect(events).toEqual([]);
    expect(orchestrator.getMetrics()).toEqual(initialMetrics);
    expect(await readdir(OUTPUT_DIR)).toEqual([]);
    expect(['SIGINT', 'SIGTERM'].map(signal => process.listenerCount(signal))).toEqual(signalListeners);
    expect(await orchestrator.run([TASK], 1, 1)).toHaveLength(1);
    expect(calls).toBeGreaterThan(0);
  });

  it('permits the last safe cycle when a run ends there', async () => {
    const orchestrator = await createOrchestrator({
      config: makeConfig(),
      adapters: { mock: createMockAdapter(), 'mock-scorer': createScoringAdapter(8) },
      cwd: TEST_DIR,
    });

    const results = await orchestrator.run([TASK], Number.MAX_SAFE_INTEGER, 1);
    expect(results.map(cycle => cycle.cycleNumber)).toEqual([Number.MAX_SAFE_INTEGER]);
    expect(orchestrator.getMetrics().cyclesCompleted).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('stops only the requested orchestrator, without broadcasting SIGINT', async () => {
    const adapters = { mock: createMockAdapter(), 'mock-scorer': createScoringAdapter(8) };
    const independent = await createOrchestrator({
      config: makeConfig({ outputDir: join(TEST_DIR, 'independent') }),
      adapters,
      cwd: TEST_DIR,
    });
    const stopped = await createOrchestrator({
      config: makeConfig(),
      adapters,
      cwd: TEST_DIR,
      onEvent: (event) => {
        if (event.type === 'cycle:complete') stopped.stop();
      },
    });
    let signalCount = 0;
    const listener = () => { signalCount++; };
    process.on('SIGINT', listener);
    try {
      const [first, second] = await Promise.all([
        stopped.run([TASK], 1, 3),
        independent.run([TASK], 1, 3),
      ]);
      expect(first).toHaveLength(1);
      expect(second).toHaveLength(3);
      expect(signalCount).toBe(0);
    } finally {
      process.off('SIGINT', listener);
    }
    // A later run must not inherit a previous stop request.
    expect(await stopped.run([TASK], 2, 1)).toHaveLength(1);
  });

  it('rejects overlapping runs without disturbing the active run', async () => {
    const orchestrator = await createOrchestrator({
      config: makeConfig(),
      adapters: { mock: createMockAdapter(), 'mock-scorer': createScoringAdapter(8) },
      cwd: TEST_DIR,
    });
    const first = orchestrator.run([TASK], 1, 2);
    await expect(orchestrator.run([TASK], 3, 1)).rejects.toThrow('A run is already active');
    expect(await first).toHaveLength(2);
    expect(await orchestrator.run([TASK], 3, 1)).toHaveLength(1);
  });

  it('keeps the cycle locked until all parallel workers settle after one fails', async () => {
    let releaseSibling!: () => void;
    const siblingGate = new Promise<void>((resolve) => { releaseSibling = resolve; });
    let markSiblingStarted!: () => void;
    const siblingStarted = new Promise<void>((resolve) => { markSiblingStarted = resolve; });
    let siblingCompleted = false;
    const fail: AgentAdapter = {
      name: 'fail',
      async send() {
        return { output: '', durationMs: 0, infraFailure: true, error: 'ECONNREFUSED' };
      },
      async isAvailable() { return true; },
    };
    const slow: AgentAdapter = {
      name: 'slow',
      async send() {
        markSiblingStarted();
        await siblingGate;
        siblingCompleted = true;
        return { output: 'Sibling finished', durationMs: 10, infraFailure: false };
      },
      async isAvailable() { return true; },
    };
    const orchestrator = await createOrchestrator({
      config: makeConfig({
        phases: ['execute', 'review'],
        agents: {
          failed: { adapter: 'fail', strengths: ['code'], timeout: 30 },
          sibling: { adapter: 'slow', strengths: ['code'], timeout: 30 },
          worker: { adapter: 'mock', strengths: ['code'], timeout: 30 },
          reviewer: { adapter: 'mock-scorer', strengths: ['review'], timeout: 30 },
        },
      }),
      adapters: { fail, slow, mock: createMockAdapter(), 'mock-scorer': createScoringAdapter(8) },
      cwd: TEST_DIR,
    });
    const parallelTask: TaskSpec = {
      ...TASK,
      phases: [
        { phase: 'execute', agent: 'failed',
          parallel: { agents: ['failed', 'sibling'], merge: 'best' } },
        { phase: 'review', agent: 'reviewer' },
      ],
    };
    let settled = false;
    const first = orchestrator.runCycle(1, parallelTask).then(
      () => { settled = true; return undefined; },
      (error: unknown) => { settled = true; return error; },
    );
    try {
      await siblingStarted;
      // Drain the immediate rejection, while the other adapter remains deliberately pending.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(settled).toBe(false);
      expect(siblingCompleted).toBe(false);
      await expect(orchestrator.runCycle(2, TASK)).rejects.toThrow('A cycle is already running');
    } finally {
      releaseSibling();
      await first;
    }
    expect(await first).toMatchObject({ message: expect.stringContaining('ECONNREFUSED') });
    expect(siblingCompleted).toBe(true);
    expect(await orchestrator.runCycle(2, TASK)).toMatchObject({ verdict: 'keep' });
  });

  it.each([false, true])('preserves concatenated worker evidence and group metrics (retry=%s)', async (retry) => {
    const calls: string[] = [];
    const worker: AgentAdapter = {
      name: 'mock',
      async send(options) {
        calls.push(options.agentId);
        const code = Array.from({length: 20}, (_, index) => `// ${options.agentId} line ${index}`).join('\n');
        return {output: `\`\`\`typescript\n${code}\n\`\`\``, durationMs: 10, infraFailure: false};
      },
      async isAvailable() { return true; },
    };
    let reviews = 0;
    const reviewer: AgentAdapter = {
      name: 'mock-scorer',
      async send(options) {
        reviews++;
        return {output: structuredReview(options.prompt, retry && reviews === 1 ? 3 : 8), durationMs: 10, infraFailure: false};
      },
      async isAvailable() { return true; },
    };
    const config = makeConfig({
      phases: ['execute', 'review'],
      agents: {
        worker: {adapter: 'mock', strengths: ['code'], timeout: 30},
        other: {adapter: 'mock', strengths: ['code'], timeout: 30},
        reviewer: {adapter: 'mock-scorer', strengths: ['review'], timeout: 30},
      },
      ratchet: { threshold: 6, maxRetries: retry ? 1 : 0, gitStrategy: 'none' },
    });
    const orchestrator = await createOrchestrator({config, adapters: {mock: worker, 'mock-scorer': reviewer}, cwd: TEST_DIR});
    const task: TaskSpec = {...TASK, phases: [
      {phase: 'execute', agent: 'worker', parallel: {agents: ['worker', 'other'], merge: 'concatenate'}},
      {phase: 'review', agent: 'reviewer'},
    ]};
    const [result] = await orchestrator.run([task], 1, 1);
    expect(result.verdict).toBe('keep');
    expect(result.retryCount).toBe(retry ? 1 : 0);
    expect(calls).toEqual(retry ? ['worker', 'other', 'worker', 'other'] : ['worker', 'other']);
    const extractions = result.phases.filter(p => p.phase === 'execute').flatMap(p => p.extractions);
    expect(extractions).toHaveLength(retry ? 4 : 2);
    expect(new Set(extractions.map(e => e.path)).size).toBe(extractions.length);
    for (const item of extractions) expect(await readFile(item.path, 'utf8')).toBe(item.content);
    expect(orchestrator.getMetrics()).toMatchObject({totalTasks: 1, cyclesCompleted: 1, successRate: 1, agents: {}});
    expect(orchestrator.getAgentStates().worker.tasksCompleted).toBe(0);
    expect(orchestrator.getAgentStates().other.tasksCompleted).toBe(0);
    expect(await readFile(join(OUTPUT_DIR, 'results.tsv'), 'utf8')).toContain('worker+other\t8.0\tkeep');
  });

  it('does not broadcast signals when stopped outside a run', async () => {
    const orchestrator = await createOrchestrator({
      config: makeConfig(),
      adapters: { mock: createMockAdapter(), 'mock-scorer': createScoringAdapter(8) },
      cwd: TEST_DIR,
    });
    let signalCount = 0;
    const listener = () => { signalCount++; };
    process.on('SIGINT', listener);
    try {
      orchestrator.stop();
      expect(signalCount).toBe(0);
    } finally {
      process.off('SIGINT', listener);
    }
  });

  it('discards when score below threshold', async () => {
    const config = makeConfig();
    const orchestrator = await createOrchestrator({
      config,
      adapters: { mock: createMockAdapter(), 'mock-scorer': createScoringAdapter(3) },
      cwd: TEST_DIR,
    });

    const results = await orchestrator.run([TASK], 1, 1);
    expect(results[0].verdict).toBe('discard');
    expect(results[0].finalScore).toBe(3);
  });

  it('emits events in correct order', async () => {
    const config = makeConfig();
    const events: ToryoEvent[] = [];

    const orchestrator = await createOrchestrator({
      config,
      adapters: { mock: createMockAdapter(), 'mock-scorer': createScoringAdapter(7) },
      cwd: TEST_DIR,
      onEvent: (e) => events.push(e),
    });

    await orchestrator.run([TASK], 1, 1);

    const types = events.map((e) => e.type);
    expect(types[0]).toBe('cycle:start');
    expect(types).toContain('phase:start');
    expect(types).toContain('phase:complete');
    expect(types).toContain('review:complete');
    expect(types[types.length - 1]).toBe('cycle:complete');
  });

  it('updates metrics after cycle', async () => {
    const config = makeConfig();
    const orchestrator = await createOrchestrator({
      config,
      adapters: { mock: createMockAdapter(), 'mock-scorer': createScoringAdapter(8) },
      cwd: TEST_DIR,
    });

    await orchestrator.run([TASK], 1, 1);
    const metrics = orchestrator.getMetrics();
    expect(metrics.cyclesCompleted).toBe(1);
    expect(metrics.totalTasks).toBe(1);
    expect(metrics.successRate).toBe(1);
  });

  it('rotates through multiple tasks', async () => {
    const task2: TaskSpec = { ...TASK, id: 'task-2', name: 'Task 2' };
    const config = makeConfig();

    const orchestrator = await createOrchestrator({
      config,
      adapters: { mock: createMockAdapter(), 'mock-scorer': createScoringAdapter(7) },
      cwd: TEST_DIR,
    });

    const results = await orchestrator.run([TASK, task2], 1, 4);
    expect(results).toHaveLength(4);
    expect(results[0].task).toBe('test-task');
    expect(results[1].task).toBe('task-2');
    expect(results[2].task).toBe('test-task');
    expect(results[3].task).toBe('task-2');
  });

  it('handles infrastructure failure gracefully', async () => {
    const failAdapter: AgentAdapter = {
      name: 'fail',
      async send(): Promise<AdapterResponse> {
        return { output: '', durationMs: 0, infraFailure: true, error: 'ECONNREFUSED' };
      },
      async isAvailable() { return true; },
    };

    const config = makeConfig({
      agents: {
        worker: { adapter: 'fail', strengths: ['code', 'plan', 'research'], timeout: 30 },
        reviewer: { adapter: 'mock-scorer', strengths: ['review', 'scoring'], timeout: 30 },
      },
    });

    const orchestrator = await createOrchestrator({
      config,
      adapters: { fail: failAdapter, 'mock-scorer': createScoringAdapter(8) },
      cwd: TEST_DIR,
    });

    // Should not throw — infra failures are caught and logged as crash
    const results = await orchestrator.run([TASK], 1, 1);
    expect(results).toHaveLength(0); // crash is caught, not added to results
  });

  it('returns agent states with trust scores', async () => {
    const config = makeConfig();
    const orchestrator = await createOrchestrator({
      config,
      adapters: { mock: createMockAdapter(), 'mock-scorer': createScoringAdapter(9) },
      cwd: TEST_DIR,
    });

    await orchestrator.run([TASK], 1, 1);
    const states = orchestrator.getAgentStates();
    expect(states.worker).toBeDefined();
    expect(states.reviewer).toBeDefined();
  });

  it('retries via Ralph Loop when score below threshold', async () => {
    let reviewCount = 0;
    const retryScorer: AgentAdapter = {
      name: 'retry-scorer',
      async send(options: AdapterSendOptions): Promise<AdapterResponse> {
        reviewCount++;
        // First review: fail. Second review (after retry): pass.
        const score = reviewCount === 1 ? 3 : 8;
        return {
          output: structuredReview(options.prompt, score),
          durationMs: 10,
          infraFailure: false,
        };
      },
      async isAvailable() { return true; },
    };

    const config = makeConfig({
      ratchet: { threshold: 6, maxRetries: 1, gitStrategy: 'none' },
      agents: {
        worker: { adapter: 'mock', strengths: ['code', 'plan', 'research'], timeout: 30 },
        reviewer: { adapter: 'retry-scorer', strengths: ['review', 'scoring', 'quality'], timeout: 30 },
      },
    });
    const events: ToryoEvent[] = [];

    const orchestrator = await createOrchestrator({
      config,
      adapters: { mock: createMockAdapter(), 'retry-scorer': retryScorer },
      cwd: TEST_DIR,
      onEvent: (e) => events.push(e),
    });

    const results = await orchestrator.run([TASK], 1, 1);
    expect(results[0].verdict).toBe('keep');
    expect(results[0].finalScore).toBe(8);
    expect(results[0].retryCount).toBe(1);

    // Should have emitted ralph:retry event
    const retryEvents = events.filter((e) => e.type === 'ralph:retry');
    expect(retryEvents).toHaveLength(1);
  });

  it('discards after max retries exhausted', async () => {
    const alwaysFailScorer: AgentAdapter = {
      name: 'fail-scorer',
      async send(options: AdapterSendOptions): Promise<AdapterResponse> {
        return { output: structuredReview(options.prompt, 2), durationMs: 10, infraFailure: false };
      },
      async isAvailable() { return true; },
    };

    const config = makeConfig({
      ratchet: { threshold: 6, maxRetries: 1, gitStrategy: 'none' },
      agents: {
        worker: { adapter: 'mock', strengths: ['code', 'plan', 'research'], timeout: 30 },
        reviewer: { adapter: 'fail-scorer', strengths: ['review', 'scoring', 'quality'], timeout: 30 },
      },
    });

    const orchestrator = await createOrchestrator({
      config,
      adapters: { mock: createMockAdapter(), 'fail-scorer': alwaysFailScorer },
      cwd: TEST_DIR,
    });

    const results = await orchestrator.run([TASK], 1, 1);
    expect(results[0].verdict).toBe('discard');
    expect(results[0].retryCount).toBe(1);
  });

  it('saves results to results.tsv', async () => {
    const { readFile } = await import('node:fs/promises');
    const config = makeConfig();

    const orchestrator = await createOrchestrator({
      config,
      adapters: { mock: createMockAdapter(), 'mock-scorer': createScoringAdapter(7) },
      cwd: TEST_DIR,
    });

    await orchestrator.run([TASK], 1, 1);

    const tsv = await readFile(join(OUTPUT_DIR, 'results.tsv'), 'utf-8');
    const lines = tsv.trim().split('\n');
    expect(lines[0]).toContain('timestamp\tcycle\ttask');
    expect(lines.length).toBe(2); // header + 1 result
    expect(lines[1]).toContain('test-task');
    expect(lines[1]).toContain('keep');
  });

  it('writes knowledge entries after cycles', async () => {
    const { readFile } = await import('node:fs/promises');
    const config = makeConfig();

    const orchestrator = await createOrchestrator({
      config,
      adapters: { mock: createMockAdapter(), 'mock-scorer': createScoringAdapter(7) },
      cwd: TEST_DIR,
    });

    await orchestrator.run([TASK], 1, 2);

    const knowledge = JSON.parse(await readFile(join(OUTPUT_DIR, 'knowledge.json'), 'utf-8'));
    expect(knowledge.entries.length).toBe(2);
    expect(knowledge.entries[0].key).toContain('cycle-1');
    expect(knowledge.entries[1].key).toContain('cycle-2');
  });

  it('tracks success rate across multiple cycles', async () => {
    let callNum = 0;
    const mixedScorer: AgentAdapter = {
      name: 'mixed-scorer',
      async send(options: AdapterSendOptions): Promise<AdapterResponse> {
        callNum++;
        // Alternate: pass, fail, pass
        const score = callNum % 2 === 1 ? 8 : 3;
        return { output: structuredReview(options.prompt, score), durationMs: 10, infraFailure: false };
      },
      async isAvailable() { return true; },
    };

    const config = makeConfig({
      ratchet: { threshold: 6, maxRetries: 0, gitStrategy: 'none' },
      agents: {
        worker: { adapter: 'mock', strengths: ['code', 'plan', 'research'], timeout: 30 },
        reviewer: { adapter: 'mixed-scorer', strengths: ['review', 'scoring', 'quality'], timeout: 30 },
      },
    });

    const orchestrator = await createOrchestrator({
      config,
      adapters: { mock: createMockAdapter(), 'mixed-scorer': mixedScorer },
      cwd: TEST_DIR,
    });

    await orchestrator.run([TASK], 1, 3);
    const metrics = orchestrator.getMetrics();
    expect(metrics.totalTasks).toBe(3);
    // 2 keeps, 1 discard = 66.7%
    expect(metrics.successRate).toBeCloseTo(0.667, 1);
  });

  describe('legacy prose review formats fail closed', () => {
    function makeScoreTest(reviewOutput: string, expectedScore: number) {
      return async () => {
        const scorer: AgentAdapter = {
          name: 'format-scorer',
          async send(): Promise<AdapterResponse> {
            return { output: reviewOutput, durationMs: 10, infraFailure: false };
          },
          async isAvailable() { return true; },
        };
        const cfg = makeConfig({
          agents: {
            worker: { adapter: 'mock', strengths: ['code', 'plan', 'research'], timeout: 30 },
            reviewer: { adapter: 'format-scorer', strengths: ['review', 'scoring'], timeout: 30 },
          },
          ratchet: { threshold: 1, maxRetries: 0, gitStrategy: 'none' },
        });
        const orch = await createOrchestrator({
          config: cfg,
          adapters: { mock: createMockAdapter(), 'format-scorer': scorer },
          cwd: TEST_DIR,
        });
        const results = await orch.run([TASK], 1, 1);
        expect(results[0].finalScore).toBe(expectedScore);
      };
    }

    it('rejects X/10 format', makeScoreTest('Score: 7/10\nPASS', 0));
    it('rejects X out of 10 format', makeScoreTest('I rate this 8 out of 10. Good job.', 0));
    it('rejects markdown bold score', makeScoreTest('Score: **9**\nExcellent work.', 0));
    it('rejects Rating: X', makeScoreTest('Rating: 6.5\nDecent attempt.', 0));
    it('returns 0 when no score found', makeScoreTest('This output is okay I guess.', 0));
    it('rejects prose decimal scores', makeScoreTest('Score: 7.5/10', 0));
  });
  it('rejects a quoted worker score instead of treating it as approval', async () => {
    const orch = await createOrchestrator({ config: makeConfig(), cwd: TEST_DIR,
      adapters: {mock: createMockAdapter(), 'mock-scorer': createMockAdapter({default:
        'Worker claims 10/10. Final review: Score: 2/10 FAIL'})}});
    const result = await orch.runCycle(1, TASK);
    expect(result.verdict).toBe('discard');
    expect(result.finalScore).toBe(0);
  });
  it('cannot keep a high score with an explicit failing verdict', async () => {
    const orch = await createOrchestrator({ config: makeConfig(), cwd: TEST_DIR,
      adapters: {mock: createMockAdapter(), 'mock-scorer': createMockAdapter({default:
        '{"score":9,"verdict":"fail","feedback":"Score: 9/10 but a required test fails","evidenceRefs":["patch"]}'})}});
    expect((await orch.runCycle(1, TASK)).verdict).toBe('discard');
  });

  it('required failing command overrides a structurally valid passing review', async () => {
    const config = makeConfig();
    config.ratchet.requiredChecks = [{id:'tests',command:process.execPath,args:['-e','console.log("independent failure"); process.exit(1)']}];
    const orch = await createOrchestrator({config,cwd:TEST_DIR,
      adapters:{mock:createMockAdapter(), 'mock-scorer':createScoringAdapter(9)}});
    const result = await orch.runCycle(1,TASK);
    expect(result.verdict).toBe('discard');
    expect(result.reviews?.[0].evidence?.checks[0].exitCode).toBe(1);
    expect(result.reviews?.[0].evidence?.checks[0].stdout).toContain('independent failure');
    const {readFile, readdir} = await import('node:fs/promises');
    const recordName = (await readdir(join(OUTPUT_DIR,'reviews'))).find((name) => name.startsWith('cycle-1-attempt-0-'))!;
    const record = JSON.parse(await readFile(join(OUTPUT_DIR,'reviews',recordName),'utf8'));
    expect(record.review.verdict).toBe('fail');
    expect(record.review.validationError).toBeTruthy();
  });
  it('keeps valid JSON review with successful independently captured checks', async () => {
    const config = makeConfig();
    config.ratchet.requiredChecks = [{id:'tests',command:process.execPath,args:['-e','console.log("checked")']}];
    const orch = await createOrchestrator({config,cwd:TEST_DIR,
      adapters:{mock:createMockAdapter(), 'mock-scorer':createScoringAdapter(7.5)}});
    const result = await orch.runCycle(1,TASK);
    expect(result.verdict).toBe('keep');
    expect(result.finalScore).toBe(7.5);
    expect(result.reviews?.[0].evidenceRefs).toHaveLength(2);
  });

  it('snapshots required checks before a caller mutates its config', async () => {
    const config = makeConfig();
    config.ratchet.requiredChecks = [{id:'required', command:process.execPath,args:['-e','process.exit(1)']}];
    const orch = await createOrchestrator({config,cwd:TEST_DIR,
      adapters:{mock:createMockAdapter(), 'mock-scorer':createScoringAdapter(9)}});
    config.ratchet.requiredChecks.length = 0;
    expect((await orch.runCycle(1,TASK)).verdict).toBe('discard');
  });
  it('preserves distinct evidence records when cycle numbers are reused', async () => {
    const orch = await createOrchestrator({config:makeConfig(),cwd:TEST_DIR,
      adapters:{mock:createMockAdapter(), 'mock-scorer':createScoringAdapter(8)}});
    await orch.runCycle(1,TASK); await orch.runCycle(1,TASK);
    const {readdir} = await import('node:fs/promises');
    expect((await readdir(join(OUTPUT_DIR,'reviews'))).length).toBe(2);
  });
  it('records successful checks accurately even when the review is invalid', async () => {
    const config = makeConfig();
    config.ratchet.requiredChecks = [{id:'tests',command:process.execPath,args:['-e','process.exit(0)']}];
    const orch = await createOrchestrator({config,cwd:TEST_DIR,
      adapters:{mock:createMockAdapter(), 'mock-scorer':createMockAdapter()}});
    const review = (await orch.runCycle(1,TASK)).reviews![0];
    expect(review.validationError).toBeTruthy();
    expect(review.checksPassed).toBe(true);
  });

  it('reviews the same task criteria given to the worker despite caller mutation', async () => {
    const task = {...TASK,acceptanceCriteria:['original acceptance criterion']};
    let prompt = '';
    const worker:AgentAdapter = {name:'mock',isAvailable:async()=>true,send:async()=>{
      task.acceptanceCriteria.length=0;task.description='changed task';
      return {output:'worker output',durationMs:1,infraFailure:false};}};
    const reviewer:AgentAdapter = {name:'mock-scorer',isAvailable:async()=>true,send:async(options)=>{
      prompt=options.prompt;return {output:structuredReview(options.prompt,8),durationMs:1,infraFailure:false};}};
    const orch = await createOrchestrator({config:makeConfig(),cwd:TEST_DIR,
      adapters:{mock:worker,'mock-scorer':reviewer}});
    await orch.runCycle(1,task);
    expect(prompt).toContain('original acceptance criterion');
    expect(prompt).not.toContain('changed task');
  });

});
