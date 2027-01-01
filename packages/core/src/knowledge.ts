/**
 * Simple JSON-based knowledge store for cross-agent context sharing.
 * NOT a graph database — just a persistent key-value store that agents
 * can read from and that the orchestrator updates with cycle results.
 *
 * @see https://github.com/JesseRWeigel/toryo/issues/1
 */

import { readFile, writeFile, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

export interface KnowledgeEntry {
  key: string;
  value: string;
  source: string;
  timestamp: string;
  tags: string[];
}

interface KnowledgeData {
  entries: KnowledgeEntry[];
}

const KnowledgeSchema = z.object({
  entries: z.array(z.object({
    key: z.string(),
    value: z.string(),
    source: z.string(),
    timestamp: z.string(),
    tags: z.array(z.string()),
  })),
});

const KNOWLEDGE_FILE = 'knowledge.json';

const DEFAULT_MAX_ENTRIES = 200;

export function createKnowledgeStore(outputDir: string, maxEntries = DEFAULT_MAX_ENTRIES) {
  const filePath = join(outputDir, KNOWLEDGE_FILE);

  // Serialize mutations on this store instance; a failed write must not
  // poison the queue. Independent processes still require a separate lock.
  let mutationTail: Promise<void> = Promise.resolve();
  function mutate(operation: () => Promise<void>): Promise<void> {
    const result = mutationTail.then(operation);
    mutationTail = result.catch(() => {});
    return result;
  }

  async function load(): Promise<KnowledgeData> {
    let raw: string;
    try {
      raw = await readFile(filePath, 'utf-8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { entries: [] };
      throw error;
    }
    try {
      return KnowledgeSchema.parse(JSON.parse(raw));
    } catch (error) {
      throw new Error(`Invalid knowledge store at ${filePath}; existing data was not modified`, { cause: error });
    }
  }

  async function save(data: KnowledgeData): Promise<void> {
    await mkdir(outputDir, { recursive: true });
    const tempDir = await mkdtemp(join(outputDir, '.knowledge-'));
    const tempPath = join(tempDir, KNOWLEDGE_FILE);
    try {
      await writeFile(tempPath, JSON.stringify(data, null, 2), { encoding: 'utf-8', mode: 0o600 });
      await rename(tempPath, filePath);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  }

  async function get(key: string): Promise<KnowledgeEntry | null> {
    const data = await load();
    return data.entries.find((e) => e.key === key) ?? null;
  }

  async function set(
    key: string,
    value: string,
    source: string,
    tags: string[] = [],
  ): Promise<void> {
    return mutate(async () => {
      const data = await load();
      const entry: KnowledgeEntry = {
        key,
        value,
        source,
        timestamp: new Date().toISOString(),
        tags,
      };

      // A refreshed entry is the newest write; keep it at the end so
      // context selection and eviction follow update order.
      const idx = data.entries.findIndex((e) => e.key === key);
      if (idx >= 0) data.entries.splice(idx, 1);
      data.entries.push(entry);

      // Evict oldest entries if over the limit
      if (maxEntries > 0 && data.entries.length > maxEntries) {
        data.entries = data.entries.slice(-maxEntries);
      }

      await save(data);
    });
  }

  async function search(query: string): Promise<KnowledgeEntry[]> {
    const data = await load();
    const lower = query.toLowerCase();
    return data.entries.filter(
      (e) =>
        e.key.toLowerCase().includes(lower) ||
        e.value.toLowerCase().includes(lower),
    );
  }

  async function getByTag(tag: string): Promise<KnowledgeEntry[]> {
    const data = await load();
    return data.entries.filter((e) => e.tags.includes(tag));
  }

  async function getRecent(n: number): Promise<KnowledgeEntry[]> {
    const data = await load();
    // Entries are ordered by most recent write; return last N
    return data.entries.slice(-n);
  }

  async function toContext(maxChars = 4000): Promise<string> {
    const data = await load();
    if (data.entries.length === 0) return '';

    const lines: string[] = ['## Previous Knowledge'];
    let charCount = lines[0].length;

    // Walk entries from newest to oldest so most recent context comes first
    for (let i = data.entries.length - 1; i >= 0; i--) {
      const e = data.entries[i];
      const line = `- **${e.key}** (${e.source}): ${e.value}`;
      // A large entry should not hide older entries that still fit.
      if (charCount + line.length + 1 > maxChars) continue;
      lines.push(line);
      charCount += line.length + 1; // +1 for newline
    }

    return lines.length > 1 ? lines.join('\n') : '';
  }

  async function clear(): Promise<void> {
    return mutate(() => save({ entries: [] }));
  }

  return { get, set, search, getByTag, getRecent, toContext, clear };
}
