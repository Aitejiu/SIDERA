// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import type { RuntimeInstallation } from '../src/features/chat/types.js';
import { RuntimesPage } from '../src/features/runtimes/RuntimesPage.js';

const runtime: RuntimeInstallation = {
  runtimeId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  kind: 'opencode',
  executablePath: '/usr/local/bin/opencode',
  version: 'v2.2.7',
  capabilities: {
    model_metadata: { status: 'supported', reasonCode: 'native_metadata', constraints: {} }
  },
  registeredAt: '2026-11-18T00:00:00.000Z'
};

afterEach(() => cleanup());

describe('runtime directory missing-value structure', () => {
  it('keeps independent health/load/cost slots instead of omitting them', () => {
    render(
      <RuntimesPage
        runtimes={[runtime]}
        configs={[]}
        loading={false}
        error={null}
        onRetry={() => undefined}
        onOpenRuntime={() => undefined}
        onChanged={() => undefined}
      />
    );
    expect(screen.getByRole('columnheader', { name: '健康' })).toBeVisible();
    expect(screen.getByRole('columnheader', { name: '实际负载' })).toBeVisible();
    expect(screen.getByRole('columnheader', { name: '费用' })).toBeVisible();
    expect(screen.getAllByText('未提供').length).toBeGreaterThanOrEqual(3);
  });
});
