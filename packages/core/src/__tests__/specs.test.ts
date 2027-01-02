import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { parseSpec, loadSpecs } from '../specs.js';
import { mkdtemp, rm, writeFile, mkdir, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('parseSpec', () => {
  it('parses content without frontmatter', () => {
    const spec = parseSpec('This is a task description', 'my-task');
    expect(spec).not.toBeNull();
    expect(spec!.id).toBe('my-task');
    expect(spec!.name).toBe('my task');
    expect(spec!.description).toBe('This is a task description');
    expect(spec!.acceptanceCriteria).toEqual([]);
    expect(spec!.phases.length).toBe(4);
  });

  it('parses acceptance criteria from body when no frontmatter', () => {
    const content = `This is a task description.

## Acceptance Criteria
- Item one
- [ ] Item two
* Item three`;

    const spec = parseSpec(content, 'my-task');
    expect(spec!.acceptanceCriteria).toEqual(['Item one', 'Item two', 'Item three']);
  });

  it('generates default phases with auto agent', () => {
    const spec = parseSpec('desc', 'task-1');
    expect(spec!.phases).toEqual([
      { phase: 'plan', agent: 'auto' },
      { phase: 'research', agent: 'auto' },
      { phase: 'execute', agent: 'auto' },
      { phase: 'review', agent: 'auto' },
    ]);
  });

  it('parses frontmatter with name and difficulty', () => {
    const content = `---
name: Build Feature X
difficulty: 0.8
tags:
  - frontend
  - urgent
---
Implement the new feature X with full test coverage.`;

    const spec = parseSpec(content, 'build-feature-x');
    expect(spec!.name).toBe('Build Feature X');
    expect(spec!.difficulty).toBe(0.8);
    expect(spec!.tags).toEqual(['frontend', 'urgent']);
    expect(spec!.description).toBe('Implement the new feature X with full test coverage.');
  });

  it('parses frontmatter phases with specific agents', () => {
    const content = `---
name: Test Task
phases:
  plan: senku
  execute: bulma
  review: vegeta
---
Description here.`;

    const spec = parseSpec(content, 'test-task');
    expect(spec!.phases).toEqual([
      { phase: 'plan', agent: 'senku' },
      { phase: 'execute', agent: 'bulma' },
      { phase: 'review', agent: 'vegeta' },
    ]);
  });

  it.each(['\r\n', '\n'])('parses Windows and BOM frontmatter (line ending %j)', (eol) => {
    const content = '\uFEFF' + [
      '---', 'name: Windows Task', 'phases:', '  execute: coder',
      'acceptance_criteria:', '  - Verify output', '---', 'Do the thing.', 'Second line.',
    ].join(eol);
    const spec = parseSpec(content, 'task');
    expect(spec?.name).toBe('Windows Task');
    expect(spec?.phases).toEqual([{ phase: 'execute', agent: 'coder' }]);
    expect(spec?.acceptanceCriteria).toEqual(['Verify output']);
    expect(spec?.description).toBe(['Do the thing.', 'Second line.'].join(eol));
  });

  it('honors CRLF frontmatter without a BOM', () => {
    const spec = parseSpec('---\r\nname: Task\r\n---\r\nBody', 'task');
    expect(spec?.name).toBe('Task');
    expect(spec?.description).toBe('Body');
  });

  it('allows immediately empty frontmatter and closing delimiter at EOF', () => {
    expect(parseSpec('---\r\n---\r\nBody', 'task')?.description).toBe('Body');
    expect(parseSpec('---\nname: Task\n---', 'task')?.description).toBe('');
  });

  it('parses acceptance criteria from frontmatter', () => {
    const content = `---
name: Task
acceptance_criteria:
  - All tests pass
  - Code coverage > 80%
---
Do the thing.`;

    const spec = parseSpec(content, 'task');
    expect(spec!.acceptanceCriteria).toEqual([
      'All tests pass',
      'Code coverage > 80%',
    ]);
  });

  it('parses acceptance criteria from body markdown', () => {
    const content = `---
name: Task
---
Do the thing.

## Acceptance Criteria
- All tests pass
- [ ] Code coverage > 80%
* Third item`;

    const spec = parseSpec(content, 'task');
    expect(spec!.acceptanceCriteria).toEqual([
      'All tests pass',
      'Code coverage > 80%',
      'Third item',
    ]);
  });

  it('stops parsing criteria at next heading', () => {
    const content = `---
name: Task
---
## Acceptance Criteria
- Item 1
- Item 2

## Notes
- Not a criterion`;

    const spec = parseSpec(content, 'task');
    expect(spec!.acceptanceCriteria).toEqual(['Item 1', 'Item 2']);
  });

  it('recognizes "Done When" as criteria heading', () => {
    const content = `---
name: Task
---
### Done When
- Feature works
- Tests pass`;

    const spec = parseSpec(content, 'task');
    expect(spec!.acceptanceCriteria).toEqual(['Feature works', 'Tests pass']);
  });

  it('recognizes "Criteria" as criteria heading', () => {
    const content = `---
name: Task
---
## Criteria
- Criterion A`;

    const spec = parseSpec(content, 'task');
    expect(spec!.acceptanceCriteria).toEqual(['Criterion A']);
  });

  it.each(['\n', '\r\n'])('rejects an unterminated frontmatter block (%j)', (eol) => {
    const content = '\uFEFF' + ['---', 'phases:', '  execute: coder', 'Task body'].join(eol);
    expect(parseSpec(content, 'bad-frontmatter')).toBeNull();
  });

  it('keeps separator lines inside a plain Markdown task', () => {
    const content = 'Task description\n\n---\nMore details';
    expect(parseSpec(content, 'plain-task')?.description).toBe(content);
  });

  it('returns null for invalid YAML frontmatter', () => {
    const content = `---
: invalid: yaml: [[[
---
Body`;

    const spec = parseSpec(content, 'bad-yaml');
    expect(spec).toBeNull();
  });

  it.each([
    'true',
    'null',
    '- name: Task',
    'name: 12',
    'difficulty: 1.5',
    'tags: frontend',
    'phases: execute',
    'phases: null',
    'phases:\n  execute: null',
    'phases:\n  execute: true',
    'phases:\n  execute: {}',
    'phases:\n  execute: { agent: "" }',
    'phases:\n  execute: { agent: coder, parallel: { agents: [coder], merge: typo } }',
    'phases:\n  execute: { agent: coder, parallel: { agents: other, merge: best } }',
    'acceptance_criteria: Tests pass',
    'reasoning_effort: typo',
  ])('returns null for malformed frontmatter: %s', (yaml) => {
    expect(parseSpec(`---\n${yaml}\n---\nBody`, 'bad-shape')).toBeNull();
  });

  it('preserves validated custom phases and object-form parallel assignments', () => {
    const content = [
      '---', 'reasoning_effort: high', 'phases:', '  custom:',
      '    agent: coder', '    parallel:', '      agents: [coder, reviewer]',
      '      merge: best', '---', 'Body',
    ].join('\n');
    const spec = parseSpec(content, 'task');
    expect(spec?.phases).toEqual([{
      phase: 'custom', agent: 'coder', parallel: { agents: ['coder', 'reviewer'], merge: 'best' },
    }]);
    expect(spec?.reasoningEffort).toBe('high');
  });

  it('handles comments-only frontmatter', () => {
    expect(parseSpec('---\n# default values\n---\nBody', 'task')?.description).toBe('Body');
  });

  it('handles empty frontmatter', () => {
    const content = `---

---
Just a description`;

    const spec = parseSpec(content, 'empty-fm');
    expect(spec).not.toBeNull();
    expect(spec!.name).toBe('empty fm');
    expect(spec!.description).toBe('Just a description');
  });

  it('replaces dashes with spaces in default name', () => {
    const spec = parseSpec('desc', 'write-unit-tests');
    expect(spec!.name).toBe('write unit tests');
  });

  it('prefers frontmatter acceptance_criteria over body parsing', () => {
    const content = `---
acceptance_criteria:
  - From frontmatter
---
## Acceptance Criteria
- From body`;

    const spec = parseSpec(content, 'task');
    expect(spec!.acceptanceCriteria).toEqual(['From frontmatter']);
  });

  it('handles checkbox-style criteria', () => {
    const content = `---
name: Task
---
## Acceptance Criteria
- [x] Completed item
- [ ] Pending item`;

    const spec = parseSpec(content, 'task');
    expect(spec!.acceptanceCriteria).toEqual(['Completed item', 'Pending item']);
  });

  it('handles asterisk bullet style', () => {
    const content = `---
name: Task
---
## Acceptance Criteria
* Item A
* Item B`;

    const spec = parseSpec(content, 'task');
    expect(spec!.acceptanceCriteria).toEqual(['Item A', 'Item B']);
  });
});

describe('loadSpecs', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'toryo-specs-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('loads markdown files from directory', async () => {
    await writeFile(join(tempDir, 'task-a.md'), '---\nname: Task A\n---\nDo A');
    await writeFile(join(tempDir, 'task-b.md'), '---\nname: Task B\n---\nDo B');
    const specs = await loadSpecs(tempDir);
    expect(specs.length).toBe(2);
    expect(specs[0].id).toBe('task-a');
    expect(specs[1].id).toBe('task-b');
  });

  it('ignores non-markdown files', async () => {
    await writeFile(join(tempDir, 'task.md'), 'desc');
    await writeFile(join(tempDir, 'readme.txt'), 'not a spec');
    await writeFile(join(tempDir, 'config.json'), '{}');
    const specs = await loadSpecs(tempDir);
    expect(specs.length).toBe(1);
  });

  it('ignores markdown-named directories while loading regular specs', async () => {
    await mkdir(join(tempDir, 'notes.md'));
    await writeFile(join(tempDir, 'task.md'), 'Do the task');
    const specs = await loadSpecs(tempDir);
    expect(specs.map(spec => spec.id)).toEqual(['task']);
  });

  it.skipIf(process.platform === 'win32')('does not follow linked markdown entries or fail on dangling links', async () => {
    await writeFile(join(tempDir, 'task.md'), 'Do the task');
    await symlink('task.md', join(tempDir, 'linked.md'), 'file');
    await symlink('missing.md', join(tempDir, 'dangling.md'), 'file');
    const specs = await loadSpecs(tempDir);
    expect(specs.map(spec => spec.id)).toEqual(['task']);
  });

  it('returns empty array for empty directory', async () => {
    const specs = await loadSpecs(tempDir);
    expect(specs).toEqual([]);
  });

  it('sorts files alphabetically', async () => {
    await writeFile(join(tempDir, 'zzz.md'), 'z');
    await writeFile(join(tempDir, 'aaa.md'), 'a');
    await writeFile(join(tempDir, 'mmm.md'), 'm');
    const specs = await loadSpecs(tempDir);
    expect(specs.map((s) => s.id)).toEqual(['aaa', 'mmm', 'zzz']);
  });

  it('skips specs with invalid YAML', async () => {
    await writeFile(join(tempDir, 'good.md'), '---\nname: Good\n---\nOK');
    await writeFile(join(tempDir, 'bad.md'), '---\n: [[[invalid\n---\nBad');
    const specs = await loadSpecs(tempDir);
    expect(specs.length).toBe(1);
    expect(specs[0].name).toBe('Good');
  });

  it('keeps valid specs when a neighboring spec has a bad phase shape', async () => {
    await writeFile(join(tempDir, 'bad.md'), '---\nphases:\n  execute: null\n---\nBad');
    await writeFile(join(tempDir, 'good.md'), '---\nphases:\n  execute: coder\n---\nGood');
    const specs = await loadSpecs(tempDir);
    expect(specs.map(s => s.id)).toEqual(['good']);
    expect(specs[0].phases).toEqual([{ phase: 'execute', agent: 'coder' }]);
  });

  it('uses filename as id without .md extension', async () => {
    await writeFile(join(tempDir, 'my-cool-task.md'), 'desc');
    const specs = await loadSpecs(tempDir);
    expect(specs[0].id).toBe('my-cool-task');
  });
});
