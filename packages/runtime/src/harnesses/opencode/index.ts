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
    reSupplyAppendOnResume: true
  },
  mcp: {
    requiresCredentialFreeBridge: false
  },
  permissions: {
    supportsNativeReadOnly: false,
    supportsSandboxReadOnlyFallback: true
  }
};
