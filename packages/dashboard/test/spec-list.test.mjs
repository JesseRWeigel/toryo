import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

test('the spec list displays filenames as text and keeps IDs intact', async () => {
  const html = readFileSync(new URL('../src/client.html', import.meta.url), 'utf8');
  const start = html.indexOf('    async function loadSpecs()');
  const end = html.indexOf('    newSpecBtn.onclick', start);
  assert.ok(start >= 0 && end > start);
  const opened = [];
  const spec = { id: 'draft "two" & notes #1', filename: 'draft "two" & notes #1.md' };
  const elements = [];
  const list = {
    replaceChildren(...children) { elements.splice(0, elements.length, ...children); },
    appendChild(child) { elements.push(child); },
    set innerHTML(_value) { throw new Error('spec filenames must not be passed to an HTML parser'); },
  };
  const context = {
    specsList: list,
    document: {
      createElement(tag) { return { tag, style: {}, dataset: {}, textContent: '' }; },
    },
    fetch: async (url) => {
      if (url === '/api/specs') return { json: async () => [spec] };
      opened.push(url);
      return { json: async () => ({ content: 'sample spec' }) };
    },
    editingSpecId: null,
    specIdInput: {},
    specContent: {},
    deleteSpecBtn: { style: {} },
    specEditor: { style: {} },
  };
  await runInNewContext(html.slice(start, end) + '\nloadSpecs();', context);
  assert.equal(elements.length, 1);
  assert.equal(elements[0].tag, 'button');
  assert.equal(elements[0].textContent, spec.filename);
  assert.equal(elements[0].dataset.id, spec.id);
  await elements[0].onclick();
  assert.deepEqual(opened, ['/api/specs/' + encodeURIComponent(spec.id)]);
  assert.equal(context.specContent.value, 'sample spec');
});
