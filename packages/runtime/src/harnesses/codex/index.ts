import path from 'node:path';
import {
  isSelectedHostSkill,
  scanHostSkillRoots
} from '../../core/skill-scan.js';
import type { HarnessDialect } from '../../contracts/index.js';

export const codexHarness: HarnessDialect = {
  id: 'codex',
  binaryNames: ['codex'],
  binaryOverrideEnv: 'OAR_CODEX_BIN',
  supportsCrossCwdResume: true,
  supportsHistoryInjection: true,
  profileEnv: {
    CODEX_HOME: '.'
  },
  persistentDirs: ['sessions'],
  credentialLinks: [
    {
      sourceRelPath: '.codex/auth.json',
      targetRelPath: 'auth.json',
      optional: true,
      kind: 'file'
    }
  ],
  configSanitization: [
    {
      sourceRelPath: '.codex/config.toml',
      targetRelPath: 'config.toml',
      format: 'toml',
      optional: true,
      omitKeys: ['mcp_servers', 'plugins', 'skills', 'hooks', 'notify', 'marketplaces'],
      omitNestedKeys: [
        ['features', 'plugins'],
        ['features', 'skills']
      ]
    }
  ],
  instructions: {
    supportsSystemPromptReplace: true,
    supportsAppendSystemPrompt: true,
    reSupplyAppendOnResume: true,
    applyAutoMemoryOff(builder) {
      builder.mergeToml('config.toml', { features: { memories: false } });
    },
    applyCompaction(compaction, builder) {
      if (compaction.autoCompactTokenLimit !== undefined) {
        builder.addLaunchArgs(
          '-c',
          `model_auto_compact_token_limit=${compaction.autoCompactTokenLimit}`
        );
      }
      if (compaction.customPrompt !== undefined) {
        builder.addLaunchArgs('-c', `compact_prompt=${JSON.stringify(compaction.customPrompt)}`);
      }
    }
  },
  skills: {
    targetRelDir: 'skills',
    isolateAmbient(ctx, builder) {
      const selected = new Set(ctx.selectedSlugs);
      const entries = scanHostSkillRoots([
        path.join(ctx.hostHome, '.agents', 'skills'),
        path.join(ctx.hostHome, '.codex', 'skills')
      ]).filter((entry) => !isSelectedHostSkill(entry, selected));
      builder.mergeToml('config.toml', {
        skills: {
          config: entries.map((entry) => ({ path: entry.skillMdPath, enabled: false }))
        }
      });
    }
  },
  mcp: {
    requiresCredentialFreeBridge: false
  },
  permissions: {
    supportsNativeReadOnly: true,
    supportsSandboxReadOnlyFallback: true,
    supportsDisallowedTools: true,
    applyNativeReadOnly(_ctx, builder) {
      builder.addLaunchArgs('-c', 'sandbox_mode="read-only"');
      return true;
    }
  }
};
