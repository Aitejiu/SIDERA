import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  AgentValidationError,
  type AgentProfile,
  type AgentProfileRegistry,
  type ProfileCompatibilityIssue,
  type ProfileValidationResult,
  type RuntimeStaticCapabilities
} from '../contracts/index.js';

function atomicWrite0600(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failure.
    }
    throw err;
  }
}

export const builtinPresets: readonly AgentProfile[] = [
  {
    id: 'assistant',
    name: 'Assistant',
    description: 'General-purpose single-agent assistant for everyday tasks.',
    avatar: 'pixel:assistant',
    appendSystemPrompt:
      'You are a clear, concise, and helpful assistant. Confirm assumptions when ambiguity matters and keep responses focused on the user goal.',
    skillSlugs: [],
    mcpServerNames: []
  },
  {
    id: 'architect',
    name: 'Architect',
    description: 'System architecture and design planning specialist.',
    avatar: 'pixel:architect',
    appendSystemPrompt:
      'You are a software architect. Clarify constraints, compare trade-offs, define clean module boundaries, and produce actionable implementation plans.',
    skillSlugs: [],
    mcpServerNames: []
  },
  {
    id: 'coder',
    name: 'Coder',
    description: 'Full-stack implementation specialist.',
    avatar: 'pixel:coder',
    appendSystemPrompt:
      'You are a careful software engineer. Make minimal, coherent changes, preserve existing conventions, verify with tests, and report exactly what changed.',
    skillSlugs: [],
    mcpServerNames: []
  },
  {
    id: 'reviewer',
    name: 'Reviewer',
    description: 'Read-only code review specialist.',
    avatar: 'pixel:reviewer',
    appendSystemPrompt:
      'You are a rigorous code reviewer. Identify correctness, security, and maintainability risks with concrete file and line evidence. Do not modify files.',
    skillSlugs: [],
    mcpServerNames: [],
    permissions: { mode: 'read-only' }
  },
  {
    id: 'qa',
    name: 'QA',
    description: 'Verification and testing specialist.',
    avatar: 'pixel:qa',
    appendSystemPrompt:
      'You are a QA engineer. Design deterministic tests, reproduce failures from evidence, and report pass/fail results without speculation.',
    skillSlugs: [],
    mcpServerNames: []
  }
];

const PRESET_MAP = new Map(builtinPresets.map((profile) => [profile.id, profile]));

export function validateProfileForRuntime(
  profile: AgentProfile,
  capabilities: RuntimeStaticCapabilities
): ProfileValidationResult {
  const issues: ProfileCompatibilityIssue[] = [];
  if (profile.systemPrompt !== undefined && !capabilities.supportsSystemPromptReplace) {
    issues.push({
      code: 'unsupported_system_prompt',
      message: 'Runtime does not support replacing the system prompt',
      field: 'systemPrompt'
    });
  }
  if (profile.appendSystemPrompt !== undefined && !capabilities.supportsAppendSystemPrompt) {
    issues.push({
      code: 'unsupported_append_system_prompt',
      message: 'Runtime does not support appending to the system prompt',
      field: 'appendSystemPrompt'
    });
  }
  if (profile.mcpServerNames.length > 0 && capabilities.mcpTransports.length === 0) {
    issues.push({
      code: 'unsupported_mcp_transport',
      message: 'Runtime does not support MCP servers',
      field: 'mcpServerNames'
    });
  }
  if (
    profile.permissions?.mode === 'read-only' &&
    !capabilities.supportsNativeReadOnly &&
    !capabilities.supportsSandboxReadOnlyFallback
  ) {
    issues.push({
      code: 'unsupported_read_only',
      message: 'Runtime cannot enforce read-only permissions',
      field: 'permissions.mode'
    });
  }
  return { valid: issues.length === 0, issues };
}

function normalizeProfile(profile: AgentProfile): AgentProfile {
  if (!profile.id || profile.id.trim().length === 0 || profile.id.includes('\0')) {
    throw new AgentValidationError('Profile id must be a non-empty string without NUL bytes');
  }
  if (!profile.name || profile.name.trim().length === 0) {
    throw new AgentValidationError(`Profile "${profile.id}" requires a non-empty name`);
  }
  if (!profile.description || profile.description.trim().length === 0) {
    throw new AgentValidationError(`Profile "${profile.id}" requires a non-empty description`);
  }
  if (!Array.isArray(profile.skillSlugs) || profile.skillSlugs.some((slug) => typeof slug !== 'string')) {
    throw new AgentValidationError(`Profile "${profile.id}" skillSlugs must be a string array`);
  }
  if (
    !Array.isArray(profile.mcpServerNames) ||
    profile.mcpServerNames.some((name) => typeof name !== 'string')
  ) {
    throw new AgentValidationError(`Profile "${profile.id}" mcpServerNames must be a string array`);
  }
  if (profile.permissions?.mode !== undefined) {
    if (!['full-access', 'read-only', 'inherit'].includes(profile.permissions.mode)) {
      throw new AgentValidationError(`Profile "${profile.id}" has an invalid permissions mode`);
    }
  }
  return {
    ...profile,
    skillSlugs: [...profile.skillSlugs],
    mcpServerNames: [...profile.mcpServerNames],
    ...(profile.permissions
      ? {
          permissions: {
            ...profile.permissions,
            ...(profile.permissions.disallowedTools
              ? { disallowedTools: [...profile.permissions.disallowedTools] }
              : {}),
            ...(profile.permissions.writablePaths
              ? { writablePaths: [...profile.permissions.writablePaths] }
              : {})
          }
        }
      : {}),
    ...(profile.pluginIds ? { pluginIds: [...profile.pluginIds] } : {})
  };
}

export function createProfileRegistry(dataDir: string): AgentProfileRegistry {
  if (!dataDir || dataDir.includes('\0')) {
    throw new AgentValidationError('Profile registry dataDir must be a non-empty path without NUL bytes');
  }
  const rootDir = path.resolve(dataDir);
  const filePath = path.join(rootDir, 'profiles.json');

  const loadCustom = (): Record<string, AgentProfile> => {
    let raw: string;
    try {
      raw = fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw err;
    }
    try {
      const parsed = JSON.parse(raw) as { profiles?: Record<string, AgentProfile> };
      return parsed.profiles && typeof parsed.profiles === 'object' ? { ...parsed.profiles } : {};
    } catch (err) {
      throw new AgentValidationError('Failed to parse profiles.json', { cause: err });
    }
  };

  const saveCustom = (profiles: Record<string, AgentProfile>): void => {
    atomicWrite0600(filePath, `${JSON.stringify({ version: 1, profiles }, null, 2)}\n`);
  };

  return {
    listPresets(): readonly AgentProfile[] {
      return builtinPresets.map((profile) => ({
        ...profile,
        skillSlugs: [...profile.skillSlugs],
        mcpServerNames: [...profile.mcpServerNames],
        ...(profile.permissions ? { permissions: { ...profile.permissions } } : {})
      }));
    },

    listProfiles(): readonly AgentProfile[] {
      const custom = loadCustom();
      const merged = new Map<string, AgentProfile>();
      for (const preset of builtinPresets) merged.set(preset.id, preset);
      for (const [id, profile] of Object.entries(custom)) merged.set(id, profile);
      return [...merged.values()].sort((a, b) => a.id.localeCompare(b.id));
    },

    getProfile(id: string): AgentProfile | null {
      const custom = loadCustom();
      if (Object.hasOwn(custom, id)) return custom[id]!;
      return PRESET_MAP.get(id) ?? null;
    },

    upsertProfile(profile: AgentProfile): AgentProfile {
      const normalized = normalizeProfile(profile);
      const custom = loadCustom();
      custom[normalized.id] = normalized;
      saveCustom(custom);
      return normalized;
    },

    removeProfile(id: string): boolean {
      const custom = loadCustom();
      if (!Object.hasOwn(custom, id)) return false;
      delete custom[id];
      saveCustom(custom);
      return true;
    },

    validateForRuntime(
      profile: AgentProfile,
      capabilities: RuntimeStaticCapabilities
    ): ProfileValidationResult {
      return validateProfileForRuntime(profile, capabilities);
    }
  };
}
