import { readFile, writeFile, appendFile, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { ResultRow, GlobalMetrics, AgentMetrics, CycleVerdict } from './types.js';

const RESULTS_HEADER = 'timestamp\tcycle\ttask\tagent\tscore\tstatus\tdescription';
const METRICS_FILE = 'metrics.json';
const RESULTS_FILE = 'results.tsv';

const count = z.number().int().nonnegative();
const rate = z.number().min(0).max(1);
const score = z.number().min(0).max(10);
const AgentMetricsSchema = z.object({
  agentId: z.string(),
  tasksCompleted: count,
  avgScore: score,
  scores: z.array(score),
  successRate: rate,
  successCount: count.optional(),
});
const GlobalMetricsSchema = z.object({
  cyclesCompleted: count,
  totalTasks: count,
  successRate: rate,
  successCount: count.optional(),
  agents: z.record(z.string(), AgentMetricsSchema),
});

export function createMetrics(outputDir: string) {
  const metricsPath = join(outputDir, METRICS_FILE);
  const resultsPath = join(outputDir, RESULTS_FILE);

  async function ensureDir(): Promise<void> {
    await mkdir(outputDir, { recursive: true });
  }

  async function loadMetrics(): Promise<GlobalMetrics> {
    let raw: string;
    try {
      raw = await readFile(metricsPath, 'utf-8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return {
        cyclesCompleted: 0,
        totalTasks: 0,
        successRate: 0,
        agents: {},
      };
    }
    try {
      const data: GlobalMetrics = JSON.parse(raw);
      GlobalMetricsSchema.parse(data);
      return data; // Retain unknown fields from newer versions.
    } catch (error) {
      throw new Error(`Invalid metrics store at ${metricsPath}; existing data was not modified`, {cause: error});
    }
  }

  async function saveMetrics(metrics: GlobalMetrics): Promise<void> {
    GlobalMetricsSchema.parse(metrics);
    const snapshot = JSON.stringify(metrics, null, 2);
    await ensureDir();
    // Publish only a complete snapshot. Interruption before rename leaves
    // the last valid metrics (including trust history) untouched.
    const tempDir = await mkdtemp(join(outputDir, '.metrics-'));
    try {
      const tempPath = join(tempDir, METRICS_FILE);
      await writeFile(tempPath, snapshot, {encoding: 'utf-8', mode: 0o600});
      await rename(tempPath, metricsPath);
    } finally {
      await rm(tempDir, {recursive: true, force: true});
    }
  }

  async function appendResult(row: ResultRow): Promise<void> {
    await ensureDir();

    // Preserve interrupted rows: a new result must start on its own line.
    // A missing/empty ledger needs a header, but other read errors must
    // never be mistaken for permission to overwrite existing results.
    let previous = '';
    try {
      previous = await readFile(resultsPath, 'utf-8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const prefix = RESULTS_HEADER.startsWith(previous)
      ? RESULTS_HEADER.slice(previous.length) + '\n'
      : previous.endsWith('\n') ? '' : '\n';

    const line = [
      row.timestamp,
      row.cycle,
      row.task,
      row.agent,
      row.score.toFixed(1),
      row.status,
      // Strip tabs and newlines from description to prevent TSV corruption
      row.description.replace(/[\t\n\r]/g, ' '),
    ].join('\t');

    await appendFile(resultsPath, prefix + line + '\n');
  }

  async function loadResults(): Promise<ResultRow[]> {
    let data: string;
    try {
      data = await readFile(resultsPath, 'utf-8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    // A partial or malformed row must not become a fictitious scored cycle
    // in status, history, export, or the resume cursor. Preserve all bytes
    // on disk, and retain valid rows (including unscored crashes/skips).
    return data.split(/\r?\n/).slice(1).flatMap((line): ResultRow[] => {
      const fields = line.split('\t');
      if (fields.length !== 7) return [];
      const [timestamp, cycle, task, agent, score, status, description] = fields;
      const cycleNumber = Number(cycle);
      const scoreNumber = Number(score);
      if (!timestamp.trim() || !task.trim() || !agent.trim() ||
          !/^\d+$/.test(cycle) || !Number.isSafeInteger(cycleNumber) || cycleNumber <= 0 ||
          !/^\d+(?:\.\d+)?$/.test(score) || !Number.isFinite(scoreNumber) || scoreNumber > 10 ||
          !['keep', 'discard', 'crash', 'skip'].includes(status)) return [];
      return [{
        timestamp, cycle: cycleNumber, task, agent, score: scoreNumber,
        status: status as CycleVerdict, description,
      }];
    });
  }

  // Count a reviewed group once overall without inventing individual scores.
  function updateGroupMetrics(metrics: GlobalMetrics, passed: boolean): GlobalMetrics {
    const totalTasks = metrics.totalTasks + 1;
    const previousSuccessCount = metrics.successCount ?? Math.round(metrics.successRate * metrics.totalTasks);
    const successCount = previousSuccessCount + (passed ? 1 : 0);
    return { ...metrics, totalTasks, successCount, successRate: successCount / totalTasks };
  }

  function updateAgentMetrics(
    metrics: GlobalMetrics,
    agentId: string,
    score: number,
    passed: boolean,
    scoreWindow = 50,
  ): GlobalMetrics {
    const existing: AgentMetrics = (Object.hasOwn(metrics.agents, agentId) ? metrics.agents[agentId] : undefined) ?? {
      agentId,
      tasksCompleted: 0,
      avgScore: 0,
      scores: [],
      successRate: 0,
      successCount: 0,
    };

    const scores = [...existing.scores, score].slice(-scoreWindow);
    const avgScore = scores.reduce((a, b) => a + b, 0) / scores.length;
    const tasksCompleted = existing.tasksCompleted + 1;
    // Use integer count to avoid floating-point drift
    const prevCount = existing.successCount ?? Math.round(existing.successRate * existing.tasksCompleted);
    const successCount = prevCount + (passed ? 1 : 0);
    const successRate = successCount / tasksCompleted;

    return {
      ...updateGroupMetrics(metrics, passed),
      agents: {
        ...metrics.agents,
        [agentId]: { agentId, tasksCompleted, avgScore, scores, successRate, successCount },
      },
    };
  }

  return {
    loadMetrics,
    saveMetrics,
    appendResult,
    loadResults,
    updateAgentMetrics,
    updateGroupMetrics,
  };
}
