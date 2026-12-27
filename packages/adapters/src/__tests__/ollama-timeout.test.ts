import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OllamaAdapter } from '../index.js';

const options = { agentId: 'test', prompt: 'synthetic', timeout: 1 };

function delayed<T>(value: T, ms: number, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(new DOMException('aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve(value);
    }, ms);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
}

describe('OllamaAdapter request deadline', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each([{ headers: 1500, body: 0 }, { headers: 0, body: 1500 }, { headers: 600, body: 600 }])(
    'times out across headers ($headers ms) and JSON body ($body ms)',
    async ({ headers, body }) => {
      const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
        const signal = init.signal!;
        return delayed({
          ok: true,
          json: () => delayed({ response: 'late' }, body, signal),
        }, headers, signal);
      });
      vi.stubGlobal('fetch', fetchMock);

      const pending = new OllamaAdapter().send(options);
      await vi.advanceTimersByTimeAsync(1500);
      expect(await pending).toMatchObject({
        output: '', durationMs: 1000, infraFailure: true, error: 'Timeout exceeded',
      });
      expect(fetchMock.mock.calls[0][1].signal!.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('returns trimmed output and clears its deadline if JSON arrives in time', async () => {
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => ({
      ok: true,
      json: () => delayed({ response: ' complete ' }, 200, init.signal!),
    }));
    vi.stubGlobal('fetch', fetchMock);
    const pending = new OllamaAdapter().send(options);
    await vi.advanceTimersByTimeAsync(200);
    expect(await pending).toMatchObject({ output: 'complete', durationMs: 200, infraFailure: false });
    expect(vi.getTimerCount()).toBe(0);
    expect(fetchMock.mock.calls[0][1].signal!.aborted).toBe(false);
  });

  it('returns HTTP errors without parsing the body and clears its deadline', async () => {
    const json = vi.fn();
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 503, statusText: 'Unavailable', json })));
    expect(await new OllamaAdapter().send(options)).toMatchObject({
      output: '', infraFailure: true, error: 'Ollama API error: 503 Unavailable',
    });
    expect(json).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('preserves JSON parsing errors and clears its deadline', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => { throw new SyntaxError('invalid JSON'); },
    })));
    expect(await new OllamaAdapter().send(options)).toMatchObject({
      output: '', infraFailure: true, error: 'invalid JSON',
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('preserves fetch errors and clears its deadline', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('connection failed'); }));
    expect(await new OllamaAdapter().send(options)).toMatchObject({
      output: '', infraFailure: true, error: 'connection failed',
    });
    expect(vi.getTimerCount()).toBe(0);
  });
});
