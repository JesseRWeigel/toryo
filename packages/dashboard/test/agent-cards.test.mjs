import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

// Run the shipped rendering and REST/WS entrypoints with a minimal DOM.
// No live provider or dashboard state is needed.
test('initial and live dashboard state render agent cards with their own config and results', async () => {
  const html = readFileSync(new URL('../src/client.html', import.meta.url), 'utf8');
  const stateStart = html.indexOf('    // --- State ---');
  const stateEnd = html.indexOf('    // --- Escape HTML', stateStart);
  const renderStart = html.indexOf('    function handleMessage(msg)');
  const renderEnd = html.indexOf('    // --- Sort handler', renderStart);
  const loadStart = html.indexOf('    async function loadInitial()');
  const loadEnd = html.indexOf('    // --- Heartbeat', loadStart);
  assert.ok(stateStart >= 0 && stateEnd > stateStart && renderStart >= 0 &&
    renderEnd > renderStart && loadStart >= 0 && loadEnd > loadStart);

  function element(tag) {
    return {
      tag,
      children: [],
      className: '',
      textContent: '',
      get firstChild() { return this.children[0]; },
      appendChild(child) { this.children.push(child); },
      removeChild(child) { this.children.splice(this.children.indexOf(child), 1); },
      classList: { add() {} },
      querySelector(selector) {
        return this.children.find(child => child.className === selector.slice(1));
      },
    };
  }
  const nodes = new Map();
  const document = {
    getElementById(id) {
      if (!nodes.has(id)) nodes.set(id, element('div'));
      return nodes.get(id);
    },
    createElement: element,
    createTextNode: text => ({ textContent: text }),
    querySelectorAll: () => [],
  };
  const metrics = {
    cyclesCompleted: 2, totalTasks: 2, successRate: 1,
    agents: {
      builder: { agentId: 'builder', tasksCompleted: 1, avgScore: 8, scores: [8], successRate: 1 },
      reviewer: { agentId: 'reviewer', tasksCompleted: 1, avgScore: 7, scores: [7], successRate: 1 },
    },
  };
  const results = [{ cycle: 2, task: 'sample', agent: 'builder', score: 8, status: 'keep', description: 'fixture' }];
  const configs = { agents: {
    builder: { adapter: 'codex', model: 'sample-model' },
    reviewer: { adapter: 'ollama' },
  } };
  const errors = [];
  const context = {
    document,
    console: { error: (...args) => errors.push(args) },
    fetch: async url => ({ json: async () => ({
      '/api/metrics': metrics,
      '/api/results': results,
      '/api/config': configs,
    })[url] }),
    live: {
      type: 'state:full',
      metrics: {
        ...metrics,
        cyclesCompleted: 3,
        agents: {
          ...metrics.agents,
          newcomer: { agentId: 'newcomer', tasksCompleted: 1, avgScore: 6, scores: [6], successRate: 1 },
        },
      },
      results: [...results, { ...results[0], cycle: 3, task: 'next' }],
    },
  };
  const script = html.slice(stateStart, stateEnd) + html.slice(renderStart, renderEnd) +
    html.slice(loadStart, loadEnd);
  await runInNewContext(script + '\nloadInitial();', context);
  assert.deepEqual(errors, [], 'valid REST state must render without a caught exception');
  function cards() {
    return document.getElementById('agentsGrid').children.map(card =>
      card.children.slice(0, 2).map(child => child.textContent));
  }
  assert.deepEqual(cards(), [['builder', 'codex / sample-model'], ['reviewer', 'ollama']]);
  assert.equal(document.getElementById('resultsBody').children.length, 1);
  runInNewContext('handleMessage(live);', context);
  assert.deepEqual(cards(), [['builder', 'codex / sample-model'], ['reviewer', 'ollama'], ['newcomer', 'unknown']]);
  assert.equal(document.getElementById('resultsBody').children.length, 2);
});
