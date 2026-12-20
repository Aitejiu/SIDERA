import path from 'node:path';
import {
  isSelectedHostSkill,
  scanHostSkillRoots
} from '../../core/skill-scan.js';
import type { HarnessDialect } from '../../contracts/index.js';

export const claudeHarness: HarnessDialect = {
  id: 'claude',
  binaryNames: ['claude'],
  binaryOverrideEnv: 'OAR_CLAUDE_BIN',
  supportsCrossCwdResume: true,
  supportsHistoryInjection: false,
  profileEnv: {
    CLAUDE_CONFIG_DIR: '.'
  },
  persistentDirs: ['projects'],
  credentialLinks: [
    {
      sourceRelPath: '.claude/.credentials.json',
      targetRelPath: '.credentials.json',
      optional: true,
      kind: 'file'
    }
  ],
  configSanitization: [
    {
      sourceRelPath: '.claude/settings.json',
      targetRelPath: 'settings.json',
      format: 'json',
      optional: true,
      omitKeys: [
        'mcpServers',
        'enabledPlugins',
        'extraKnownMarketplaces',
        'enabledMcpjsonServers',
        'disabledMcpjsonServers',
        'enableAllProjectMcpServers',
        'hooks',
        'statusLine'
      ],
      embeddedEnvKey: 'env'
    },
    {
      sourceRelPath: '.claude.json',
      targetRelPath: '.claude.json',
      format: 'json',
      optional: true,
      pickKeys: [
        'oauthAccount',
        'hasCompletedOnboarding',
        'userID',
        'numStartups',
        'installMethod'
      ]
    }
  ],
  instructions: {
    supportsSystemPromptReplace: true,
    supportsAppendSystemPrompt: true,
    reSupplyAppendOnResume: true,
    applyAutoMemoryOff(builder) {
      builder.setNativeMemoryDefault('off');
      builder.setEnv('CLAUDE_CODE_DISABLE_AUTO_MEMORY', '1');
    },
    applyCompaction(compaction, builder) {
      if (compaction.autoCompactPercent !== undefined) {
        builder.setEnv('CLAUDE_AUTOCOMPACT_PCT_OVERRIDE', String(compaction.autoCompactPercent));
      }
    }
  },
  skills: {
    targetRelDir: 'skills',
    isolateAmbient(ctx, builder) {
      const selected = new Set(ctx.selectedSlugs);
      const entries = scanHostSkillRoots([
        path.join(ctx.hostHome, '.agents', 'skills'),
        path.join(ctx.hostHome, '.claude', 'skills')
      ]).filter((entry) => !isSelectedHostSkill(entry, selected));
      if (entries.length === 0) return;
      const names = [
        ...new Set(
          entries.flatMap((entry) =>
            entry.frontmatterName !== undefined && entry.frontmatterName !== entry.dirName
              ? [entry.dirName, entry.frontmatterName]
              : [entry.dirName]
          )
        )
      ].sort();
      builder.mergeJson('settings.json', {
        permissions: {
          deny: names.flatMap((name) => [`Skill(${name})`, `Skill(${name} *)`])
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
    applyNativeReadOnly(ctx, builder) {
      if (ctx.options.userQuestions === 'host') {
        return false;
      }
      builder.addLaunchArgs('--permission-mode', 'plan');
      return true;
    }
  }
};
