import type { HarnessDialect } from '../contracts/index.js';
import { antigravityHarness } from './antigravity/index.js';
import { claudeHarness } from './claude/index.js';
import { codexHarness } from './codex/index.js';
import { dshHarness } from './dsh/index.js';
import { opencodeHarness } from './opencode/index.js';
import { createPassthroughHarness } from './passthrough.js';
import { piHarness } from './pi/index.js';

export {
  claudeHarness,
  codexHarness,
  antigravityHarness,
  opencodeHarness,
  piHarness,
  dshHarness
};

export const passthroughHarnesses: readonly HarnessDialect[] = [
  createPassthroughHarness({
    id: 'kimi',
    binaryNames: ['kimi'],
    binaryOverrideEnv: 'OAR_KIMI_BIN',
    profileEnv: { KIMI_CODE_HOME: '.' },
    supportsSystemPromptReplace: false,
    supportsAppendSystemPrompt: false,
    supportsDisallowedTools: false
  }),
  createPassthroughHarness({
    id: 'grok',
    binaryNames: ['grok'],
    binaryOverrideEnv: 'OAR_GROK_BIN',
    profileEnv: { GROK_HOME: '.' },
    reSupplyAppendOnResume: false,
    supportsDisallowedTools: false
  }),
  createPassthroughHarness({
    id: 'qwen',
    binaryNames: ['qwen'],
    binaryOverrideEnv: 'OAR_QWEN_BIN',
    profileEnv: { QWEN_HOME: '.' },
    supportsDisallowedTools: true
  }),
  createPassthroughHarness({
    id: 'factory',
    binaryNames: ['droid'],
    binaryOverrideEnv: 'OAR_FACTORY_BIN',
    profileEnv: { FACTORY_HOME_OVERRIDE: '.' },
    supportsDisallowedTools: false
  }),
  createPassthroughHarness({
    id: 'qoder',
    binaryNames: ['qodercli'],
    binaryOverrideEnv: 'OAR_QODER_BIN',
    minVersion: '1.1.78',
    profileEnv: { QODER_HOME: '.' },
    supportsDisallowedTools: true
  }),
  createPassthroughHarness({
    id: 'codebuddy',
    binaryNames: ['codebuddy'],
    binaryOverrideEnv: 'OAR_CODEBUDDY_BIN',
    profileEnv: { CODEBUDDY_CONFIG_DIR: '.' },
    supportsAppendSystemPrompt: false,
    supportsDisallowedTools: true
  }),
  createPassthroughHarness({
    id: 'devin',
    binaryNames: ['devin'],
    binaryOverrideEnv: 'OAR_DEVIN_BIN',
    profileEnv: { XDG_DATA_HOME: 'xdg-data' },
    supportsSystemPromptReplace: false,
    supportsAppendSystemPrompt: false,
    supportsDisallowedTools: false
  }),
  createPassthroughHarness({
    id: 'bottega',
    binaryNames: ['bottega'],
    binaryOverrideEnv: 'OAR_BOTTEGA_BIN',
    minVersion: '0.3.0',
    profileEnv: { BOTTEGA_HOME: '.' },
    supportsSystemPromptReplace: false,
    supportsDisallowedTools: false
  }),
  createPassthroughHarness({
    id: 'muse',
    binaryNames: ['muse'],
    binaryOverrideEnv: 'OAR_MUSE_BIN',
    profileEnv: { XDG_CONFIG_HOME: 'xdg-config' },
    supportsSystemPromptReplace: false,
    supportsAppendSystemPrompt: true,
    supportsDisallowedTools: false
  })
];

export function createBuiltinHarnesses(): readonly HarnessDialect[] {
  return [
    claudeHarness,
    codexHarness,
    antigravityHarness,
    opencodeHarness,
    piHarness,
    dshHarness,
    ...passthroughHarnesses
  ];
}
