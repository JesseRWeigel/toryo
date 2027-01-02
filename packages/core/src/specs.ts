import { readdir, readFile } from 'node:fs/promises';
import { join, extname, basename } from 'node:path';
import { parseDocument } from 'yaml';
import { z } from 'zod';
import type { TaskSpec, PhaseAssignment } from './types.js';
import { BUILT_IN_PHASES } from './types.js';

const FRONTMATTER_RE = /^\uFEFF?---\r?\n((?:[^\n]*\n)*?)---(?:\r?\n|$)([\s\S]*)$/;

// YAML syntax alone does not guarantee a valid TaskSpec. Validate before
// transforming assignments so an invalid agent cannot silently become auto.
const AgentIdSchema = z.string().refine((value) => value.trim().length > 0);
const SpecPhaseSchema = z.union([
  AgentIdSchema,
  z.object({
    agent: AgentIdSchema,
    parallel: z.object({
      agents: z.array(AgentIdSchema),
      merge: z.enum(['concatenate', 'best']),
    }).optional(),
  }),
]);

const SpecFrontmatterSchema = z.object({
  name: z.string().optional(),
  phases: z.record(z.string().min(1), SpecPhaseSchema).optional(),
  difficulty: z.number().min(0).max(1).optional(),
  tags: z.array(z.string()).optional(),
  acceptance_criteria: z.array(z.string()).optional(),
  reasoning_effort: z.enum(['none', 'low', 'medium', 'high', 'max']).optional(),
});

export async function loadSpecs(specsPath: string): Promise<TaskSpec[]> {
  const entries = await readdir(specsPath, { withFileTypes: true });
  const mdFiles = entries
    .filter((entry) => entry.isFile() && extname(entry.name) === '.md')
    .map((entry) => entry.name)
    .sort();

  const specs: TaskSpec[] = [];

  for (const file of mdFiles) {
    const content = await readFile(join(specsPath, file), 'utf-8');
    const spec = parseSpec(content, basename(file, '.md'));
    if (spec) specs.push(spec);
  }

  return specs;
}

export function parseSpec(content: string, defaultId: string): TaskSpec | null {
  const match = content.match(FRONTMATTER_RE);

  if (!match) {
    // An opening delimiter without a closing delimiter is malformed metadata,
    // not a plain task. Never fall back to auto-routing incomplete assignments.
    if (/^\uFEFF?---(?:\r?\n|$)/.test(content)) return null;
    // No frontmatter — treat entire content as description
    return {
      id: defaultId,
      name: defaultId.replace(/-/g, ' '),
      description: content.trim(),
      acceptanceCriteria: parseAcceptanceCriteria(content),
      phases: defaultPhases(),
    };
  }

  const [, yamlBlock, body] = match;
  let raw: unknown;
  try {
    const document = parseDocument(yamlBlock);
    if (document.errors.length > 0) return null;
    // An empty YAML document (including comments) is different from a scalar
    // such as an explicit null, which is not a frontmatter mapping.
    raw = document.contents === null ? {} : document.toJS();
  } catch {
    return null;
  }
  const validated = SpecFrontmatterSchema.safeParse(raw);
  if (!validated.success) return null;
  const frontmatter = validated.data;

  const acceptanceCriteria = frontmatter.acceptance_criteria ?? parseAcceptanceCriteria(body);

  const phases: PhaseAssignment[] = frontmatter.phases
    ? Object.entries(frontmatter.phases).map(([phase, value]) => {
        if (typeof value === 'string') {
          return { phase, agent: value };
        }
        // Object form: { agent, parallel? }
        const assignment: PhaseAssignment = { phase, agent: value.agent };
        if (value.parallel) {
          assignment.parallel = {
            agents: value.parallel.agents,
            merge: value.parallel.merge,
          };
        }
        return assignment;
      })
    : defaultPhases();

  return {
    id: defaultId,
    name: frontmatter.name ?? defaultId.replace(/-/g, ' '),
    description: body.trim(),
    acceptanceCriteria,
    phases,
    difficulty: frontmatter.difficulty,
    tags: frontmatter.tags,
    reasoningEffort: frontmatter.reasoning_effort,
  };
}

export function defaultPhases(): PhaseAssignment[] {
  return BUILT_IN_PHASES.map(phase => ({ phase, agent: 'auto' }));
}

/** Parse acceptance criteria from markdown body (lines starting with - [ ] or - ) */
function parseAcceptanceCriteria(body: string): string[] {
  const lines = body.split('\n');
  const criteria: string[] = [];
  let inCriteriaSection = false;

  for (const line of lines) {
    const trimmed = line.trim();

    if (/^#{1,3}\s*(acceptance|criteria|done when)/i.test(trimmed)) {
      inCriteriaSection = true;
      continue;
    }

    if (inCriteriaSection) {
      if (trimmed.startsWith('#')) break; // new section
      const bulletMatch = trimmed.match(/^[-*]\s*(?:\[.\]\s*)?(.+)/);
      if (bulletMatch) {
        criteria.push(bulletMatch[1].trim());
      }
    }
  }

  return criteria;
}
