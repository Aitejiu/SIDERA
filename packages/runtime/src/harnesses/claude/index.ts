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
        'enableAllProjectMcpServers'
      ]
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
    reSupplyAppendOnResume: true
  },
  mcp: {
    requiresCredentialFreeBridge: false
  },
  permissions: {
    supportsNativeReadOnly: true,
    supportsSandboxReadOnlyFallback: true
  }
};
