import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { createNodeWebSocket } from '@hono/node-ws';
import { watch } from 'chokidar';
import { readFile, writeFile, readdir, unlink, mkdir, lstat, open } from 'node:fs/promises';
import { constants, existsSync } from 'node:fs';
import { resolve, join, extname, basename } from 'node:path';
import type { WSContext } from 'hono/ws';

// --- Configuration ---
const PORT = parseInt(process.env.TORYO_DASH_PORT || '3100', 10);
const OUTPUT_DIR = resolve(process.env.TORYO_OUTPUT_DIR || '.toryo');
const METRICS_FILE = join(OUTPUT_DIR, 'metrics.json');
const RESULTS_FILE = join(OUTPUT_DIR, 'results.tsv');

// --- Client HTML ---
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

function loadClientHTML(): string {
  // Try src directory first (dev mode), then dist directory
  const candidates = [
    join(__dirname, 'client.html'),
    join(__dirname, '..', 'src', 'client.html'),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return readFileSync(p, 'utf-8');
  }
  return '<h1>client.html not found</h1>';
}

const CLIENT_HTML = loadClientHTML();

// --- Data reading helpers ---

interface ResultRow {
  timestamp: string;
  cycle: number;
  task: string;
  agent: string;
  score: number;
  status: string;
  description: string;
}

interface GlobalMetrics {
  cyclesCompleted: number;
  totalTasks: number;
  successRate: number;
  agents: Record<string, {
    agentId: string;
    tasksCompleted: number;
    avgScore: number;
    scores: number[];
    successRate: number;
  }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isCount(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isRange(value: unknown, max: number): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= max;
}

// Match core's persisted metrics schema and check the optional rendering
// fields too. A corrupt snapshot must not interrupt the independent results
// table or replace the last valid metrics in connected browsers.
function isMetrics(value: unknown): value is GlobalMetrics {
  if (!isRecord(value) || !isCount(value.cyclesCompleted) || !isCount(value.totalTasks) ||
      !isRange(value.successRate, 1) || (value.successCount !== undefined && !isCount(value.successCount)) ||
      !isRecord(value.agents)) return false;
  return Object.values(value.agents).every(agent =>
    isRecord(agent) && typeof agent.agentId === 'string' &&
    isCount(agent.tasksCompleted) && isRange(agent.avgScore, 10) &&
    Array.isArray(agent.scores) && agent.scores.every(score => isRange(score, 10)) &&
    isRange(agent.successRate, 1) &&
    (agent.successCount === undefined || isCount(agent.successCount)) &&
    (agent.trustScore == null || isRange(agent.trustScore, 1)) &&
    (agent.autonomyLevel == null || typeof agent.autonomyLevel === 'string'));
}

async function readMetrics(): Promise<GlobalMetrics | null> {
  try {
    if (!existsSync(METRICS_FILE)) return null;
    const raw = await readFile(METRICS_FILE, 'utf-8');
    const metrics: unknown = JSON.parse(raw);
    return isMetrics(metrics) ? metrics : null;
  } catch {
    return null;
  }
}

async function readResults(): Promise<ResultRow[]> {
  try {
    if (!existsSync(RESULTS_FILE)) return [];
    const raw = await readFile(RESULTS_FILE, 'utf-8');
    // Match core metrics.loadResults(): partial writes and corrupt rows
    // must not appear as fictitious scores. In particular NaN/Infinity
    // would serialize as null and break the browser's score.toFixed().
    return raw.split(/\r?\n/).slice(1).flatMap((line): ResultRow[] => {
      const fields = line.split('\t');
      if (fields.length !== 7) return [];
      const [timestamp, cycle, task, agent, score, status, description] = fields;
      const cycleNumber = Number(cycle);
      const scoreNumber = Number(score);
      if (!timestamp.trim() || !task.trim() || !agent.trim() ||
          !/^\d+$/.test(cycle) || !Number.isSafeInteger(cycleNumber) || cycleNumber <= 0 ||
          !/^\d+(?:\.\d+)?$/.test(score) || !Number.isFinite(scoreNumber) || scoreNumber > 10 ||
          !['keep', 'discard', 'crash', 'skip'].includes(status)) return [];
      return [{ timestamp, cycle: cycleNumber, task, agent, score: scoreNumber, status, description }];
    });
  } catch {
    return [];
  }
}

// --- Hono app ---

const app = new Hono();
const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });

// This local editor has no authentication. Restrict both HTTP and WebSocket
// requests to the actual loopback listener; reject unrelated browser origins.
let listenerPort = PORT;
app.use('*', async (c, next) => {
  const host = c.req.header('host')?.toLowerCase();
  const portSuffix = listenerPort === 80 ? '' : `:${listenerPort}`;
  if (host !== `localhost${portSuffix}` && host !== `127.0.0.1${portSuffix}`) {
    return c.text('Invalid dashboard host', 403);
  }
  const origin = c.req.header('origin');
  if (origin !== undefined && origin !== `http://${host}`) {
    return c.text('Invalid dashboard origin', 403);
  }
  await next();
});

// Track connected clients
const clients = new Set<WSContext>();

// Serve dashboard HTML
app.get('/', (c) => {
  return c.html(CLIENT_HTML);
});

// REST API endpoints
app.get('/api/metrics', async (c) => {
  const metrics = await readMetrics();
  return c.json(metrics || {});
});

app.get('/api/results', async (c) => {
  const results = await readResults();
  return c.json(results);
});

// Config endpoint — provides agent adapter/model info for the dashboard
const CONFIG_FILE = resolve(process.env.TORYO_CONFIG_FILE || 'toryo.config.json');

app.get('/api/config', async (c) => {
  try {
    if (!existsSync(CONFIG_FILE)) return c.json({});
    const raw = await readFile(CONFIG_FILE, 'utf-8');
    const config = JSON.parse(raw);
    // The browser only needs display names. Do not forward additional config,
    // which may contain private tool details or unvalidated custom credentials.
    const agents = Object.fromEntries(
      Object.entries(config.agents || {}).flatMap(([id, profile]) => {
        if (!profile || typeof profile !== 'object') return [];
        const { adapter, model } = profile as Record<string, unknown>;
        return [[id, {
          ...(typeof adapter === 'string' ? { adapter } : {}),
          ...(typeof model === 'string' ? { model } : {}),
        }]];
      }),
    );
    return c.json({ agents });
  } catch {
    return c.json({});
  }
});

// --- Spec editor API ---

const SPECS_DIR = resolve(process.env.TORYO_SPECS_DIR || 'specs');

/** Resolve a spec path and verify it stays within SPECS_DIR (prevents path traversal) */
function safeSpecPath(id: string): string | null {
  if (!id || /[\\/]/.test(id)) return null;
  const filePath = resolve(SPECS_DIR, `${id}.md`);
  if (dirname(filePath) !== SPECS_DIR) return null;
  return filePath;
}

// Only regular files are editable specs. Check before opening, and on
// platforms supporting O_NOFOLLOW refuse links even if replaced during open.
async function specKind(filePath: string): Promise<'regular' | 'missing' | 'other'> {
  try {
    return (await lstat(filePath)).isFile() ? 'regular' : 'other';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw error;
  }
}

const noFollow = (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0);
async function readSpec(filePath: string): Promise<string> {
  if (await specKind(filePath) !== 'regular') throw new Error('Spec not found');
  const handle = await open(filePath, constants.O_RDONLY | noFollow);
  try {
    if (!(await handle.stat()).isFile()) throw new Error('Spec not found');
    return await handle.readFile('utf-8');
  } finally {
    await handle.close();
  }
}

app.get('/api/specs', async (c) => {
  try {
    if (!existsSync(SPECS_DIR)) return c.json([]);
    const files = await readdir(SPECS_DIR, { withFileTypes: true });
    const specs = [];
    for (const file of files.filter((f) => f.isFile() && extname(f.name) === '.md').map(f => f.name).sort()) {
      try {
        const content = await readSpec(join(SPECS_DIR, file));
        specs.push({ id: basename(file, '.md'), filename: file, content });
      } catch {
        // A disappearing or unreadable individual spec must not hide others.
      }
    }
    return c.json(specs);
  } catch {
    return c.json([]);
  }
});

app.get('/api/specs/:id', async (c) => {
  const id = c.req.param('id');
  const filePath = safeSpecPath(id);
  if (!filePath) return c.json({ error: 'Invalid spec ID' }, 400);
  try {
    const content = await readSpec(filePath);
    return c.json({ id, filename: `${id}.md`, content });
  } catch {
    return c.json({ error: 'Spec not found' }, 404);
  }
});

app.put('/api/specs/:id', async (c) => {
  const id = c.req.param('id');
  const filePath = safeSpecPath(id);
  if (!filePath) return c.json({ error: 'Invalid spec ID' }, 400);
  const body = await c.req.json<{ content?: unknown } | null>().catch(() => null);
  if (typeof body?.content !== 'string' || !body.content) {
    return c.json({ error: 'content must be a non-empty string' }, 400);
  }

  await mkdir(SPECS_DIR, { recursive: true });
  if (await specKind(filePath) === 'other') return c.json({ error: 'Not a regular spec' }, 409);
  try {
    const handle = await open(filePath, constants.O_WRONLY | constants.O_CREAT | noFollow);
    try {
      if (!(await handle.stat()).isFile()) return c.json({ error: 'Not a regular spec' }, 409);
      await handle.truncate(0);
      await handle.writeFile(body.content, 'utf-8');
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') return c.json({ error: 'Not a regular spec' }, 409);
    throw error;
  }
  return c.json({ id, filename: `${id}.md`, saved: true });
});

app.post('/api/specs', async (c) => {
  const body = await c.req.json<{ id?: unknown; content?: unknown } | null>().catch(() => null);
  if (typeof body?.id !== 'string' || !body.id ||
      typeof body.content !== 'string' || !body.content) {
    return c.json({ error: 'id and content must be non-empty strings' }, 400);
  }

  const safeId = body.id.replace(/[^a-z0-9-]/gi, '-').toLowerCase();
  await mkdir(SPECS_DIR, { recursive: true });
  const filePath = join(SPECS_DIR, `${safeId}.md`);

  try {
    await writeFile(filePath, body.content, { encoding: 'utf-8', flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return c.json({ error: 'Spec already exists' }, 409);
    throw error;
  }
  return c.json({ id: safeId, filename: `${safeId}.md`, saved: true }, 201);
});

app.delete('/api/specs/:id', async (c) => {
  const id = c.req.param('id');
  const filePath = safeSpecPath(id);
  if (!filePath) return c.json({ error: 'Invalid spec ID' }, 400);
  try {
    if (await specKind(filePath) === 'other') return c.json({ error: 'Not a regular spec' }, 409);
    await unlink(filePath);
    return c.json({ id, deleted: true });
  } catch {
    return c.json({ error: 'Spec not found' }, 404);
  }
});

// WebSocket endpoint
app.get(
  '/ws',
  upgradeWebSocket(() => ({
    onOpen(_event, ws) {
      clients.add(ws);
      console.log(`[dashboard] Client connected (${clients.size} total)`);
    },
    onClose(_event, ws) {
      clients.delete(ws);
      console.log(`[dashboard] Client disconnected (${clients.size} total)`);
    },
    onMessage(event, ws) {
      // Handle ping/pong or ignore
      const data = typeof event.data === 'string' ? event.data : '';
      if (data === 'ping') {
        ws.send(JSON.stringify({ type: 'pong' }));
      }
    },
  }))
);

function broadcast(data: object) {
  const msg = JSON.stringify(data);
  for (const ws of clients) {
    try {
      ws.send(msg);
    } catch {
      clients.delete(ws);
    }
  }
}

// --- File watching ---

async function pushFullState() {
  const [metrics, results] = await Promise.all([readMetrics(), readResults()]);
  broadcast({
    type: 'state:full',
    metrics: metrics || null,
    results,
    timestamp: new Date().toISOString(),
  });
}

// Make first-run monitoring work even when no agent has created its output yet.
await mkdir(OUTPUT_DIR, { recursive: true });
const watcher = watch([METRICS_FILE, RESULTS_FILE], {
  ignoreInitial: true,
  awaitWriteFinish: { stabilityThreshold: 300, pollInterval: 100 },
});

watcher.on('change', async (path) => {
  console.log(`[dashboard] File changed: ${path}`);
  await pushFullState();
});

watcher.on('add', async (path) => {
  console.log(`[dashboard] File added: ${path}`);
  await pushFullState();
});

// Do not accept browser connections until initial watch registration is complete.
await new Promise<void>((resolve, reject) => {
  watcher.once('ready', resolve);
  watcher.once('error', reject);
});
console.log(`[dashboard] Watching ${OUTPUT_DIR} for changes`);

// --- Start server ---

const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: PORT }, (info) => {
  listenerPort = info.port;
  console.log(`
  ┌─────────────────────────────────────────┐
  │  棟梁 Toryo Dashboard                   │
  │  http://localhost:${info.port}                 │
  │  Watching: ${OUTPUT_DIR}
  └─────────────────────────────────────────┘
  `);
});

injectWebSocket(server);
