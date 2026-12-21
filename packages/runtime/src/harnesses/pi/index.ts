import path from 'node:path';
import {
  isSelectedHostSkill,
  scanHostSkillRoots
} from '../../core/skill-scan.js';
import type { HarnessDialect } from '../../contracts/index.js';

export const piHarness: HarnessDialect = {
  id: 'pi',
  binaryNames: ['pi'],
  binaryOverrideEnv: 'OAR_PI_BIN',
  minVersion: '1.4.0',
  supportsCrossCwdResume: false,
  supportsHistoryInjection: false,
  profileEnv: {
    PI_CODING_AGENT_DIR: '.',
    OAR_PI_AGENT_DIR: '.'
  },
  credentialLinks: [
    {
      sourceRelPath: '.pi/agent/auth.json',
      targetRelPath: 'auth.json',
      optional: true,
      kind: 'file'
    },
    {
      sourceRelPath: '.pi/agent/models.json',
      targetRelPath: 'models.json',
      optional: true,
      kind: 'file'
    }
  ],
  configSanitization: [
    {
      sourceRelPath: '.pi/agent/settings.json',
      targetRelPath: 'settings.json',
      format: 'json',
      optional: true,
      omitKeys: ['skills', 'packages', 'extensions', 'mcpServers', 'mcp']
    }
  ],
  instructions: {
    supportsSystemPromptReplace: true,
    supportsAppendSystemPrompt: true,
    reSupplyAppendOnResume: true
  },
  skills: {
    targetRelDir: 'skills',
    isolateAmbient(ctx, builder) {
      const selected = new Set(ctx.selectedSlugs);
      const entries = scanHostSkillRoots([
        path.join(ctx.hostHome, '.agents', 'skills')
      ]).filter((entry) => !isSelectedHostSkill(entry, selected));
      if (entries.length === 0) return;
      builder.mergeJson('settings.json', {
        skills: entries.map((entry) => `-${entry.skillMdPath}`)
      });
    }
  },
  mcp: {
    requiresCredentialFreeBridge: false
  },
  permissions: {
    supportsNativeReadOnly: false,
    supportsSandboxReadOnlyFallback: true,
    supportsDisallowedTools: true
  }
};
