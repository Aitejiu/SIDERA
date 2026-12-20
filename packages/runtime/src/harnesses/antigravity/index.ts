import type { HarnessDialect } from '../../contracts/index.js';

export const antigravityHarness: HarnessDialect = {
  id: 'antigravity',
  binaryNames: ['agy'],
  binaryOverrideEnv: 'OAR_ANTIGRAVITY_BIN',
  minVersion: '1.5.0',
  supportsCrossCwdResume: false,
  supportsHistoryInjection: false,
  profileEnv: {
    HOME: 'home',
    GEMINI_HOME: 'home/.gemini'
  },
  persistentDirs: [
    'home/.gemini/antigravity-cli',
    'home/.agents/skills',
    'home/.gemini/config/skills'
  ],
  credentialLinks: [
    {
      sourceRelPath: '.gemini/antigravity-cli/antigravity-oauth-token',
      targetRelPath: 'home/.gemini/antigravity-cli/antigravity-oauth-token',
      optional: true,
      kind: 'file'
    },
    {
      sourceRelPath: '.gemini/antigravity-cli/conversations',
      targetRelPath: 'home/.gemini/antigravity-cli/conversations',
      optional: true,
      kind: 'dir'
    },
    {
      sourceRelPath: '.gemini/oauth_creds.json',
      targetRelPath: 'home/.gemini/oauth_creds.json',
      optional: true,
      kind: 'file'
    },
    {
      sourceRelPath: '.gemini/google_accounts.json',
      targetRelPath: 'home/.gemini/google_accounts.json',
      optional: true,
      kind: 'file'
    },
    {
      sourceRelPath: '.gemini/installation_id',
      targetRelPath: 'home/.gemini/installation_id',
      optional: true,
      kind: 'file'
    },
    {
      sourceRelPath: '.gitconfig',
      targetRelPath: 'home/.gitconfig',
      optional: true,
      kind: 'file'
    }
  ],
  configSanitization: [
    {
      sourceRelPath: '.gemini/settings.json',
      targetRelPath: 'home/.gemini/settings.json',
      format: 'json',
      optional: true,
      omitKeys: ['mcpServers', 'skills', 'extensions']
    }
  ],
  instructions: {
    supportsSystemPromptReplace: false,
    supportsAppendSystemPrompt: true,
    reSupplyAppendOnResume: true
  },
  mcp: {
    requiresCredentialFreeBridge: true
  },
  permissions: {
    supportsNativeReadOnly: false,
    supportsSandboxReadOnlyFallback: true
  }
};
