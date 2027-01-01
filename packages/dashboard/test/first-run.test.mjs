import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFile, mkdtemp, mkdir, writeFile, readFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { request } from 'node:http';

function withTimeout(promise, description, timeout = 10000) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(description)), timeout);
    }),
  ]).finally(() => clearTimeout(timer));
}

test('a dashboard opened before the first run receives the first results without a reload', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'toryo-dashboard-test-'));
  const output = join(root, 'not-yet-created');
  const config = join(root, 'toryo.config.json');
  const specs = join(root, 'specs');
  await mkdir(specs);
  const specId = 'draft & notes #1';
  await writeFile(join(specs, specId + '.md'), 'original sample');
  await writeFile(config, JSON.stringify({
    agents: {
      builder: { adapter: 'codex', model: 'sample-model', tools: ['internal-tool'], extra: { token: 'synthetic-config-value' } },
      reviewer: { adapter: 'ollama', strengths: ['review'], model: null },
    },
  }));
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, TORYO_DASH_PORT: '0', TORYO_OUTPUT_DIR: output, TORYO_CONFIG_FILE: config, TORYO_SPECS_DIR: specs },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let socket;
  t.after(async () => {
    socket?.close();
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await once(child, 'exit');
    }
    await rm(root, { recursive: true, force: true });
  });

  let stdout = '';
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const port = await withTimeout(new Promise((resolve, reject) => {
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      const match = stdout.match(/http:\/\/localhost:(\d+)/);
      if (match) resolve(Number(match[1]));
    });
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`Dashboard exited ${code}: ${stderr}`)));
  }), 'Dashboard did not start');

  await t.test('dashboard only accepts loopback host and same-origin browser requests', async () => {
    const base = `http://127.0.0.1:${port}`;
    // Fetch treats Host as a controlled header; use the native HTTP client
    // for explicit authority tests against the local fixture.
    const requestStatus = (headers) => new Promise((resolve, reject) => {
      const req = request(base + '/api/config', { headers }, (response) => {
        response.resume();
        resolve(response.statusCode);
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(await requestStatus({ Host: `localhost:${port}` }), 200);
    assert.equal(await requestStatus({ Host: `unrelated.invalid:${port}` }), 403);
    assert.equal((await fetch(base + '/api/config', { headers: { Origin: 'https://unrelated.invalid' } })).status, 403);
    assert.equal((await fetch(base + '/api/config', { headers: { Origin: base } })).status, 200);
    assert.equal((await fetch(base + '/api/config', { headers: { Origin: 'null' } })).status, 403);
  });

  await t.test('WebSocket handshake requires a same-origin browser request', async () => {
    const status = (origin) => withTimeout(new Promise((resolve, reject) => {
      const req = request(`http://127.0.0.1:${port}/ws`, {
        headers: {
          Origin: origin, Connection: 'Upgrade', Upgrade: 'websocket',
          'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version': '13',
        },
      }, response => {
        response.resume();
        resolve(response.statusCode);
      });
      req.on('upgrade', (response, socket) => {
        socket.destroy();
        resolve(response.statusCode);
      });
      req.on('error', reject);
      req.end();
    }), 'WebSocket handshake timed out');
    assert.equal(await status(`http://127.0.0.1:${port}`), 101);
    assert.equal(await status('https://unrelated.invalid'), 403);
  });

  await t.test('config API exposes only the dashboard display fields', async () => {
    const result = await (await fetch(`http://127.0.0.1:${port}/api/config`)).json();
    assert.deepEqual(result, { agents: {
      builder: { adapter: 'codex', model: 'sample-model' },
      reviewer: { adapter: 'ollama' },
    } });
  });

  await t.test('spec API accepts encoded filenames from the dashboard', async () => {
    const base = `http://127.0.0.1:${port}/api/specs`;
    const listed = await (await fetch(base)).json();
    assert.deepEqual(listed, [{ id: specId, filename: specId + '.md', content: 'original sample' }]);
    const url = `${base}/${encodeURIComponent(specId)}`;
    assert.equal((await (await fetch(url)).json()).content, 'original sample');
    const saved = await fetch(url, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'updated sample' }),
    });
    assert.equal(saved.status, 200);
    assert.equal((await (await fetch(url)).json()).content, 'updated sample');
    assert.equal((await fetch(url, { method: 'DELETE' })).status, 200);
    assert.equal((await fetch(url)).status, 404);
  });

  await t.test('malformed spec requests cannot truncate or create files', async (subtest) => {
    const base = `http://127.0.0.1:${port}/api/specs`;
    const existing = join(specs, 'preserve.md');
    subtest.after(() => rm(existing, { force: true }));
    await writeFile(existing, 'original content');
    const send = (url, method, body) => fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body,
    });
    for (const body of ['{"content":42}', '{"content":{}}', '{"content":[]}', '{', 'null']) {
      const response = await send(base + '/preserve', 'PUT', body);
      assert.equal(await readFile(existing, 'utf8'), 'original content');
      assert.equal(response.status, 400);
    }
    for (const body of ['{', 'null', '{"id":42,"content":"text"}', '{"id":"bad","content":{}}']) {
      assert.equal((await send(base, 'POST', body)).status, 400);
    }
    await assert.rejects(readFile(join(specs, 'bad.md')), { code: 'ENOENT' });
  });

  await t.test('spec API only exposes and edits regular spec files', async (subtest) => {
    // Ordinary linked workspace notes are not owned by the spec editor.
    const note = join(root, 'sample-note.md');
    await writeFile(note, 'fixture note');
    try {
      await symlink(note, join(specs, 'linked.md'), 'file');
      await symlink(join(root, 'not-created.md'), join(specs, 'dangling.md'), 'file');
    } catch (error) {
      if (error.code === 'EPERM' || error.code === 'ENOSYS') {
        subtest.skip('Symlink creation unavailable');
        return;
      }
      throw error;
    }
    const base = `http://127.0.0.1:${port}/api/specs`;
    await mkdir(join(specs, 'directory.md'));
    await writeFile(join(specs, 'real.md'), 'real spec');
    assert.deepEqual(await (await fetch(base)).json(), [{ id: 'real', filename: 'real.md', content: 'real spec' }]);
    assert.equal((await fetch(base + '/linked')).status, 404);
    assert.equal((await fetch(base + '/linked', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'editor sample' }),
    })).status, 409);
    assert.equal(await readFile(note, 'utf8'), 'fixture note');
    assert.equal((await fetch(base + '/dangling', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'editor sample' }),
    })).status, 409);
    assert.equal((await fetch(base, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'dangling', content: 'editor sample' }),
    })).status, 409);
    assert.equal((await fetch(base + '/linked', { method: 'DELETE' })).status, 409);
    assert.equal((await fetch(base + '/real')).status, 200);
    assert.equal((await fetch(base + '/real', { method: 'DELETE' })).status, 200);
    // Concurrent creation must never overwrite the successful create.
    const create = (content) => fetch(base, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'new-spec', content }),
    });
    const created = await Promise.all([create('sample one'), create('sample two')]);
    assert.deepEqual(created.map(r => r.status).sort(), [201, 409]);
    assert.equal(await readFile(join(specs, 'new-spec.md'), 'utf8'),
      created[0].status === 201 ? 'sample one' : 'sample two');

  });

  const firstMetrics = { cyclesCompleted: 1, totalTasks: 1, successRate: 1, agents: {} };
  socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const waitForCycle = (cycle) => new Promise((resolve) => {
    const onMessage = ({ data }) => {
      const state = JSON.parse(data);
      if (state.type === 'state:full' && state.metrics?.cyclesCompleted === cycle &&
          state.results?.some(row => row.task === (cycle === 2 ? 'task-skip' : 'task-1'))) {
        socket.removeEventListener('message', onMessage);
        resolve(state);
      }
    };
    socket.addEventListener('message', onMessage);
  });
  const firstState = waitForCycle(1);
  await withTimeout(once(socket, 'open'), 'WebSocket did not open');
  assert.deepEqual(await (await fetch(`http://127.0.0.1:${port}/api/results`)).json(), []);
  await mkdir(output, { recursive: true });
  await writeFile(join(output, 'metrics.json'), JSON.stringify(firstMetrics));
  const resultsPath = join(output, 'results.tsv');
  const raw = [
    'timestamp\tcycle\ttask\tagent\tscore\tstatus\tdescription',
    '2026-12-22T00:00:00Z\t1\ttask-1\tagent-1\t7.5\tkeep\tSynthetic completion',
    '2026-12-22T00:00:00Z\t999partial\ttask-bad-cycle\tagent-1\t7.5\tkeep\tFictitious cycle',
    '2026-12-22T00:00:00Z\t1\ttask-bad-score\tagent-1\tNaN\tkeep\tWould serialize as null',
    '2026-12-22T00:00:00Z\t1\ttask-infinity\tagent-1\tInfinity\tkeep\tWould serialize as null',
    '2026-12-22T00:00:00Z\t1\ttask-short\tagent-1',
    '2026-12-22T00:00:00Z\t1\ttask-range\tagent-1\t11\tkeep\tImpossible score',
    '2026-12-22T00:00:00Z\t1\ttask-unknown-status\tagent-1\t8\tunknown\tUnknown verdict',
    '',
  ].join('\r\n');
  await writeFile(resultsPath, raw);
  const state = await withTimeout(firstState, 'Connected dashboard never received first run results');
  assert.deepEqual(state.metrics, firstMetrics);
  await t.test('REST and live results ignore malformed rows without losing legitimate results', async () => {
    const expected = [{ timestamp: '2026-12-22T00:00:00Z', cycle: 1, task: 'task-1',
      agent: 'agent-1', score: 7.5, status: 'keep', description: 'Synthetic completion' }];
    const rest = await (await fetch(`http://127.0.0.1:${port}/api/results`)).json();
    assert.deepEqual({ rest, live: state.results }, { rest: expected, live: expected });
    assert.equal(await readFile(resultsPath, 'utf8'), raw);
  });

  const secondState = waitForCycle(2);
  const secondMetrics = { ...firstMetrics, cyclesCompleted: 2, totalTasks: 2 };
  await writeFile(join(output, 'metrics.json'), JSON.stringify(secondMetrics));
  await appendFile(join(output, 'results.tsv'),
    '2026-12-22T00:01:00Z\t2\ttask-2\tagent-1\t8.0\tkeep\tSecond completion\n' +
    '2026-12-22T00:01:00Z\t3\ttask-crash\tagent-1\t0.0\tcrash\t\n' +
    '2026-12-22T00:01:00Z\t4\ttask-skip\tagent-1\t0.0\tskip\tNot run\n');
  const updated = await withTimeout(secondState, 'Connected dashboard never received updated results');
  assert.deepEqual(updated.metrics, secondMetrics);
  assert.deepEqual(updated.results.slice(1), [
    { timestamp: '2026-12-22T00:01:00Z', cycle: 2, task: 'task-2', agent: 'agent-1', score: 8, status: 'keep', description: 'Second completion' },
    { timestamp: '2026-12-22T00:01:00Z', cycle: 3, task: 'task-crash', agent: 'agent-1', score: 0, status: 'crash', description: '' },
    { timestamp: '2026-12-22T00:01:00Z', cycle: 4, task: 'task-skip', agent: 'agent-1', score: 0, status: 'skip', description: 'Not run' },
  ]);

  await t.test('invalid dashboard metrics do not prevent REST or live results updating', async () => {
    const invalid = { ...secondMetrics, agents: { builder: null } };
    const metricsPath = join(output, 'metrics.json');
    const rawMetrics = JSON.stringify(invalid);
    await writeFile(metricsPath, rawMetrics);
    const fresh = new Promise(resolve => {
      const listener = ({ data }) => {
        const next = JSON.parse(data);
        if (next.type === 'state:full' && next.results?.some(row => row.task === 'task-after-invalid-metrics')) {
          socket.removeEventListener('message', listener);
          resolve(next);
        }
      };
      socket.addEventListener('message', listener);
    });
    await appendFile(resultsPath, '2026-12-22T00:02:00Z\t5\ttask-after-invalid-metrics\tagent-1\t7.0\tkeep\tValid result\n');
    const next = await withTimeout(fresh, 'Dashboard did not refresh results after invalid metrics');
    const rest = await (await fetch(`http://127.0.0.1:${port}/api/metrics`)).json();
    assert.deepEqual({ rest, live: next.metrics }, { rest: {}, live: null });
    assert.equal(await readFile(metricsPath, 'utf8'), rawMetrics);
    for (const corrupt of [
      { ...secondMetrics, agents: [] },
      { ...secondMetrics, successRate: '1' },
      { ...secondMetrics, agents: { builder: { agentId: 'builder', tasksCompleted: 1, avgScore: '8', scores: [8], successRate: 1 } } },
      { ...secondMetrics, agents: { builder: { agentId: 'builder', tasksCompleted: 1, avgScore: 8, scores: [8], successRate: 1, trustScore: 'high' } } },
    ]) {
      await writeFile(metricsPath, JSON.stringify(corrupt));
      assert.deepEqual(await (await fetch(`http://127.0.0.1:${port}/api/metrics`)).json(), {});
    }
    const recovered = { ...secondMetrics, cyclesCompleted: 5, agents: { builder: { agentId: 'builder', tasksCompleted: 1, avgScore: 8, scores: [8], successRate: 1, trustScore: .8, autonomyLevel: 'guided' } } };
    await writeFile(metricsPath, JSON.stringify(recovered));
    assert.deepEqual(await (await fetch(`http://127.0.0.1:${port}/api/metrics`)).json(), recovered);
  });

});
