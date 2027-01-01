import { describe, it, expect } from 'vitest';
import { InMemoryBus } from './bus.js';
import { createTaskContext } from './task-context.js';
import type { BusMessage } from './messages.js';

describe('createTaskContext', () => {
  it('streams updates then resolves result on task:response', async () => {
    const bus = new InMemoryBus();

    // Stand-in worker: when it sees a request, emit an update then a response.
    bus.subscribe('fixed-id', (msg: BusMessage) => {
      if (msg.type !== 'task:request') return;
      queueMicrotask(() => {
        bus.publish({
          type: 'task:update',
          taskId: msg.taskId,
          taskName: msg.taskName,
          update: { step: 1 },
        });
        bus.publish({
          type: 'task:response',
          taskId: msg.taskId,
          taskName: msg.taskName,
          ok: true,
          result: { answer: 42 },
        });
      });
    });

    const ctx = createTaskContext(bus, 'plan', { q: 'hi' }, { taskId: 'fixed-id' });
    const events: string[] = [];
    for await (const ev of ctx) events.push(ev.type);

    expect(events).toEqual(['task:update', 'task:response']);
    const result = await ctx.result;
    expect(result.ok).toBe(true);
    expect(result.result).toEqual({ answer: 42 });
  });

  it('ignores messages with the same correlation ID but a different task name', async () => {
    const bus = new InMemoryBus();
    const taskId = 'shared-correlation';
    const ctx = createTaskContext(bus, 'plan', null, { taskId });

    bus.publish({ type: 'task:update', taskId, taskName: 'review', update: 'wrong' });
    bus.publish({ type: 'task:cancel', taskId, taskName: 'review', reason: 'wrong' });
    bus.publish({ type: 'task:response', taskId, taskName: 'review', ok: true, result: 'wrong' });
    bus.publish({ type: 'task:update', taskId, taskName: 'plan', update: 'correct' });
    bus.publish({ type: 'task:response', taskId, taskName: 'plan', ok: true, result: 'correct' });

    const events: BusMessage[] = [];
    for await (const ev of ctx) events.push(ev);
    expect(events.map((event) => event.taskName)).toEqual(['plan', 'plan']);
    expect((await ctx.result).result).toBe('correct');
  });

  it('local cancellation wins over a synchronous worker response to cancel', async () => {
    const bus = new InMemoryBus();
    const taskId = 'cancel-race';
    let cancelCount = 0;

    // A worker subscribed before the context may report completion while
    // the in-process bus is delivering the cancellation.
    bus.subscribe(taskId, (msg) => {
      if (msg.type !== 'task:cancel') return;
      cancelCount++;
      bus.publish({
        type: 'task:response',
        taskId,
        taskName: msg.taskName,
        ok: true,
        result: 'late completion',
      });
    });

    const ctx = createTaskContext(bus, 'plan', null, { taskId });
    const iter = ctx[Symbol.asyncIterator]();
    const next = iter.next();
    ctx.cancel('user cancelled');
    ctx.cancel('duplicate cancellation');

    await expect(ctx.result).rejects.toThrow('user cancelled');
    await expect(next).rejects.toThrow('user cancelled');
    await expect(iter.next()).rejects.toThrow('user cancelled');
    expect(cancelCount).toBe(1);
  });

  it('rejects result and iterator when timeoutMs elapses without a response', async () => {
    const bus = new InMemoryBus();
    // Silent worker — never responds.
    bus.subscribe('t-timeout', () => {});

    const ctx = createTaskContext(
      bus,
      'plan',
      null,
      { taskId: 't-timeout', timeoutMs: 20 }
    );

    await expect(ctx.result).rejects.toThrow(/timed out/);
    // Iterator should also surface the rejection when drained after timeout.
    const iter = ctx[Symbol.asyncIterator]();
    await expect(iter.next()).rejects.toThrow(/timed out/);
  });
});
