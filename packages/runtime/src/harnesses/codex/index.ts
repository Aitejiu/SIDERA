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
      omitKeys: ['mcp_servers', 'plugins', 'skills'],
      omitNestedKeys: [
        ['features', 'plugins'],
        ['features', 'skills']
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
