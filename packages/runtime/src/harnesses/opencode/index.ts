import type { HarnessDialect } from '../../contracts/index.js';

export const opencodeHarness: HarnessDialect = {
  id: 'opencode',
  binaryNames: ['opencode'],
  binaryOverrideEnv: 'OAR_OPENCODE_BIN',
  minVersion: '1.18.30',
  supportsCrossCwdResume: false,
  supportsHistoryInjection: false,
  profileEnv: {
    XDG_CONFIG_HOME: 'xdg-config',
    XDG_DATA_HOME: 'xdg-data',
    OPENCODE_CONFIG: null,
    OPENCODE_CONFIG_DIR: null
  },
  persistentDirs: ['xdg-config/opencode', 'xdg-data/opencode'],
  credentialLinks: [
    {
      sourceRelPath: '.local/share/opencode/auth.json',
      targetRelPath: 'xdg-data/opencode/auth.json',
      optional: true,
      kind: 'file'
    }
  ],
  configSanitization: [
    {
      sourceRelPath: '.config/opencode/opencode.json',
      fallbackSourceRelPaths: ['.config/opencode/opencode.jsonc'],
      targetRelPath: 'xdg-config/opencode/opencode.json',
      format: 'jsonc',
      optional: true,
      omitKeys: ['mcp', 'mcpServers', 'plugin', 'plugins', 'skills', 'instructions']
    }
  ],
  instructions: {
    supportsSystemPromptReplace: true,
    supportsAppendSystemPrompt: true,
    reSupplyAppendOnResume: true,
    applyCompaction(compaction, builder) {
      if (compaction.customPrompt !== undefined) {
        builder.mergeJson('xdg-config/opencode/opencode.json', {
          agent: { compaction: { prompt: compaction.customPrompt } },
          agents: { compaction: { system: compaction.customPrompt } }
        });
      }
    }
  },
  skills: {
    targetRelDir: 'xdg-config/opencode/skills',
    isolateAmbient(ctx, builder) {
      const allowEntries: Array<[string, string]> = ctx.selectedSlugs.map((slug) => [
        slug,
        'allow'
      ]);
      builder.mergeJson('xdg-config/opencode/opencode.json', {
        permission: {
          skill: Object.fromEntries([['*', 'deny'], ...allowEntries])
        }
      });
    }
  },
  mcp: {
    requiresCredentialFreeBridge: false
  },
  permissions: {
    supportsNativeReadOnly: false,
    supportsSandboxReadOnlyFallback: true,
    supportsDisallowedTools: false
  }
};
