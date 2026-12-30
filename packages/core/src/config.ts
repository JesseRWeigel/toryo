import { z } from 'zod';
import type { ToryoConfig } from './types.js';
import { defaultPhases } from './specs.js';

const KNOWN_ADAPTERS = ['claude-code', 'aider', 'gemini-cli', 'codex', 'cursor', 'cline', 'ollama', 'custom'];
const KNOWN_PROVIDERS = ['ntfy', 'slack', 'discord', 'webhook', 'none'];

const AgentProfileSchema = z.object({
  adapter: z.string().refine(
    (v) => KNOWN_ADAPTERS.includes(v),
    { error: (issue) => `Unknown adapter "${issue.input}". Available: ${KNOWN_ADAPTERS.join(', ')}` },
  ),
  model: z.string().optional(),
  strengths: z.array(z.string()).min(1, 'At least one strength is required'),
  weaknesses: z.array(z.string()).optional(),
  timeout: z.number().positive('Timeout must be positive').default(900),
  tools: z.array(z.string()).optional(),
});

const RequiredCheckSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]+$/),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  timeoutMs: z.number().int().positive().max(600000).default(60000),
}).strict();

const RatchetSchema = z.object({
  requiredChecks: z.array(RequiredCheckSchema).refine(
    (checks) => new Set(checks.map((check) => check.id)).size === checks.length,
    'Required check IDs must be unique',
  ).optional(),
  threshold: z.number().min(0).max(10).default(6.0),
  maxRetries: z.number().int().min(0).default(1),
  gitStrategy: z.enum(['commit-revert', 'branch-per-task', 'none']).default('commit-revert'),
});

const TrustRangeSchema = z.object({
  trustRange: z.tuple([z.number().min(0).max(1), z.number().min(0).max(1)]),
  minTasks: z.number().int().min(0).optional(),
});

const DelegationSchema = z.object({
  initialTrust: z.number().min(0).max(1).default(0.5),
  scoreWindow: z.number().int().positive().default(50),
  levels: z.object({
    supervised: TrustRangeSchema.default({ trustRange: [0, 0.6] }),
    guided: TrustRangeSchema.default({ trustRange: [0.6, 0.8], minTasks: 5 }),
    autonomous: TrustRangeSchema.default({ trustRange: [0.8, 1.0], minTasks: 10 }),
  }).prefault({}),
}).prefault({});

const NotificationSchema = z.object({
  provider: z.string().refine(
    (v) => KNOWN_PROVIDERS.includes(v),
    { error: (issue) => `Unknown notification provider "${issue.input}". Available: ${KNOWN_PROVIDERS.join(', ')}` },
  ).default('none'),
  target: z.string().default(''),
  events: z.array(z.string()).default([]),
}).optional();

const ProjectContextSchema = z.object({
  projectDir: z.string().optional(),
  include: z.array(z.string()).optional(),
  exclude: z.array(z.string()).optional(),
  maxContextChars: z.number().positive().optional(),
}).optional();

// Inline tasks are already structured, unlike Markdown frontmatter. Supply
// defaults only for omitted fields; malformed supplied fields must fail before
// any adapter availability probe or orchestration takes place.
const NonBlankString = z.string().refine(value => value.trim().length > 0, 'Must not be blank');

const InlinePhaseSchema = z.object({
  phase: NonBlankString,
  agent: NonBlankString,
  prompt: z.string().optional(),
  parallel: z.object({
    agents: z.array(NonBlankString),
    merge: z.enum(['concatenate', 'best']),
  }).optional(),
});

const InlineTaskSchema = z.object({
  id: NonBlankString,
  name: z.string(),
  description: z.string(),
  acceptanceCriteria: z.array(z.string()).default(() => []),
  phases: z.array(InlinePhaseSchema).default(defaultPhases),
  difficulty: z.number().min(0).max(1).optional(),
  tags: z.array(z.string()).optional(),
  reasoningEffort: z.enum(['none', 'low', 'medium', 'high', 'max']).optional(),
});

const InlineTasksSchema = z.array(InlineTaskSchema);
const TasksSchema = z.unknown().transform((value, ctx) => {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) {
    ctx.addIssue({ code: 'custom', message: 'Expected a specs directory path or inline task array' });
    return z.NEVER;
  }
  const result = InlineTasksSchema.safeParse(value);
  if (!result.success) {
    // Preserve indices and nested field paths rather than emitting the coarse
    // invalid_union error for a string-or-array schema.
    for (const issue of result.error.issues) {
      ctx.addIssue({ code: 'custom', path: issue.path, message: issue.message });
    }
    return z.NEVER;
  }
  return result.data;
});

const ToryoConfigSchema = z.object({
  name: z.string().optional(),
  agents: z.record(z.string(), AgentProfileSchema).refine(
    (agents) => Object.keys(agents).length > 0,
    'At least one agent must be defined',
  ),
  tasks: TasksSchema,
  rotation: z.array(z.string()).optional(),
  ratchet: RatchetSchema.prefault({}),
  delegation: DelegationSchema,
  outputDir: z.string().default('.toryo'),
  notifications: NotificationSchema,
  phases: z.array(z.string()).optional(),
  context: ProjectContextSchema,
  // Node timers overflow to 1ms above the signed 32-bit millisecond limit.
  delayBetweenCycles: z.number().min(0).max(2147483.647).optional(),
});

export interface ConfigValidationResult {
  success: boolean;
  config?: ToryoConfig;
  errors?: string[];
}

export function validateConfig(raw: unknown): ConfigValidationResult {
  const result = ToryoConfigSchema.safeParse(raw);

  if (result.success) {
    return { success: true, config: result.data as ToryoConfig };
  }

  const errors = result.error.issues.map((issue) => {
    const path = issue.path.join('.');
    return path ? `${path}: ${issue.message}` : issue.message;
  });

  return { success: false, errors };
}
