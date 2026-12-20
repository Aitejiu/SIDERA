import type { HarnessDialect } from '../../contracts/index.js';

export const dshHarness: HarnessDialect = {
  id: 'dsh',
  binaryNames: ['dsh'],
  binaryOverrideEnv: 'OAR_DSH_BIN',
  minVersion: '0.2.1-rc.5',
  supportsCrossCwdResume: false,
  supportsHistoryInjection: false,
  profileEnv: {
    DSH_HOME: '.'
  },
  credentialLinks: [
    {
      sourceRelPath: '.dsh/.credentials.yaml',
      targetRelPath: '.credentials.yaml',
      optional: true,
      kind: 'file'
    },
    {
      sourceRelPath: '.dsh/.env',
      targetRelPath: '.env',
      optional: true,
      kind: 'file'
    },
    {
      sourceRelPath: '.dsh/auth.json',
      targetRelPath: 'auth.json',
      optional: true,
      kind: 'file'
    },
    {
      sourceRelPath: '.dsh/providers.json',
      targetRelPath: 'providers.json',
      optional: true,
      kind: 'file'
    }
  ],
  configSanitization: [
    {
      sourceRelPath: '.dsh/config.json',
      targetRelPath: 'config.json',
      format: 'json',
      optional: true,
      omitKeys: ['mcpServers', 'skills', 'plugins']
    }
  ],
  instructions: {
    supportsSystemPromptReplace: true,
    supportsAppendSystemPrompt: true,
    reSupplyAppendOnResume: true
  },
  skills: {
    targetRelDir: 'skills'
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
