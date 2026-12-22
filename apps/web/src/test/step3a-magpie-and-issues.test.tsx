// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent } from '@testing-library/react';
import { ctx } from '../shared/core';
import { UsageTrend } from '../panels/runtimes/UsageTrend';
import { Runtime } from '../panels/runtimes/RuntimesPanel';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

function renderNode(node: any) {
  act(() => {
    flushSync(() => root.render(node));
  });
}

async function settle(rounds = 6) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timed out');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

const dates = ['2026-12-16', '2026-12-17', '2026-12-18', '2026-12-19', '2026-12-20', '2026-12-21', '2026-12-22'];
const dayTotals = [100, 50, 75, 0, 0, 0, 0];
const xCosts = [3, 1.5, 2.25, 0, 0, 0, 0];
const xTokens = [3000, 1500, 2250, 0, 0, 0, 0];
const yCosts = dayTotals.map((total, index) => total - xCosts[index]!);
const yTokens = dayTotals.map((total, index) => total * 1000 - xTokens[index]!);

function makeUsage() {
  const byModel = [
    {
      modelKey: 'openai/X',
      modelId: 'X',
      providerId: 'openai',
      sessions: 3,
      requests: 3,
      totalTokens: xTokens.reduce((sum, value) => sum + value, 0),
      costUsd: xCosts.reduce((sum, value) => sum + value, 0),
      priced: true
    },
    {
      modelKey: 'anthropic/Y',
      modelId: 'Y',
      providerId: 'anthropic',
      sessions: 3,
      requests: 3,
      totalTokens: yTokens.reduce((sum, value) => sum + value, 0),
      costUsd: yCosts.reduce((sum, value) => sum + value, 0),
      priced: true
    }
  ];
  const series = dates.map((date, index) => ({
    date,
    totalTokens: dayTotals[index]! * 1000,
    costUsd: dayTotals[index]!,
    sessions: dayTotals[index] ? 1 : 0,
    requests: dayTotals[index] ? 1 : 0,
    byModel: [
      { modelKey: 'openai/X', providerId: 'openai', modelId: 'X', requests: xCosts[index] ? 1 : 0, totalTokens: xTokens[index]!, costUsd: xCosts[index]! },
      { modelKey: 'anthropic/Y', providerId: 'anthropic', modelId: 'Y', requests: yCosts[index] ? 1 : 0, totalTokens: yTokens[index]!, costUsd: yCosts[index]! }
    ],
    byProvider: [
      { providerId: 'openai', requests: xCosts[index] ? 1 : 0, totalTokens: xTokens[index]!, costUsd: xCosts[index]! },
      { providerId: 'anthropic', requests: yCosts[index] ? 1 : 0, totalTokens: yTokens[index]!, costUsd: yCosts[index]! }
    ],
    byRuntimeKind: [
      { kind: 'codex', requests: dayTotals[index] ? 1 : 0, totalTokens: dayTotals[index]! * 1000, costUsd: dayTotals[index]! }
    ]
  }));
  return {
    computedAt: '2026-12-22T12:00:00.000Z',
    days: 7,
    refreshing: false,
    availableProviders: [{ providerId: 'openai' }, { providerId: 'anthropic' }],
    totals: {
      sessions: 6,
      requests: 6,
      succeeded: 6,
      failed: 0,
      inputTokens: 200000,
      outputTokens: 25000,
      cacheReadTokens: 30000,
      cacheWriteTokens: 1000,
      totalTokens: 225000,
      costUsd: 225,
      cacheSavingsUsd: 12,
      unpricedRequests: 0,
      cacheHitRate: 0.15
    },
    series,
    byModel,
    byProvider: [
      { providerId: 'openai', sessions: 3, requests: 3, totalTokens: 6750, costUsd: 6.75, priced: true, unpricedRequests: 0 },
      { providerId: 'anthropic', sessions: 3, requests: 3, totalTokens: 218250, costUsd: 218.25, priced: true, unpricedRequests: 0 }
    ],
    byRuntimeKind: [
      { kind: 'codex', sessions: 6, requests: 6, totalTokens: 225000, costUsd: 225, priced: true, unpricedRequests: 0 }
    ],
    byRole: []
  };
}

function mockFetch(usage: any, calls?: string[]) {
  vi.stubGlobal('EventSource', EventTarget);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string) => {
      const path = String(input);
      calls?.push(path);
      if (path.includes('usage?')) return jsonResponse({ ok: true, data: usage });
      if (path.includes('updates?')) return jsonResponse({ ok: true, data: { items: {}, jobs: [] } });
      if (path.includes('runtimes/sync')) return jsonResponse({ ok: true, data: { synced: true, count: 1 } });
      return jsonResponse({ ok: true, data: {} });
    })
  );
}

const appBase: any = {
  rt: [],
  roles: [],
  configs: [],
  prefs: {},
  keys: [],
  res: [],
  refresh: vi.fn(async () => undefined),
  go: vi.fn(),
  pop: vi.fn(),
  dark: false
};

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    flushSync(() => root.render(null));
  });
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Step 3A Magpie interactive usage chart', () => {
  it('recomputes ceiling on hover without network or pin, pins/restores and reports only the focused model in tooltips', async () => {
    const calls: string[] = [];
    mockFetch(makeUsage(), calls);
    renderNode(
      <ctx.Provider value={appBase}>
        <UsageTrend kind="all" />
      </ctx.Provider>
    );
    await waitFor(() => container.querySelectorAll('.usageGraph .dayBar').length === 7);
    const callsAfterLoad = calls.length;

    // Switch to cost metric (local only, zero network requests).
    const metricTabs = [...container.querySelectorAll<HTMLButtonElement>('.plotHeading .seg button')];
    fireEvent.click(metricTabs[1]!);
    expect(calls.length).toBe(callsAfterLoad);
    expect(container.querySelector('.trendFocusText')?.textContent).toContain('全部模型');
    expect(container.querySelector('.trendFocusText')?.textContent).toContain('$225.00');
    expect(container.querySelector('.usageMetrics strong')?.textContent).toBe('$225.00');
    const defaultLabels = [...container.querySelectorAll('.usageGraph .gridLine span')].map((el) => el.textContent);
    expect(defaultLabels).toEqual(['$25.00', '$50.00', '$75.00', '$100.00']);

    const xLegend = [...container.querySelectorAll<HTMLButtonElement>('.modelLegend button')].find((button) =>
      button.textContent?.includes('X')
    )!;
    expect(xLegend).toBeTruthy();
    fireEvent.mouseEnter(xLegend);
    expect(calls.length).toBe(callsAfterLoad);
    expect([...container.querySelectorAll('.usageGraph .gridLine span')].map((el) => el.textContent)).toEqual([
      '$0.75',
      '$1.50',
      '$2.25',
      '$3.00'
    ]);
    const bars = container.querySelectorAll<HTMLButtonElement>('.usageGraph .dayBar');
    expect(bars[0]!.querySelector<HTMLElement>('span')?.style.height).toBe('100%');
    expect(bars[0]!.querySelectorAll('i')).toHaveLength(1);
    expect(container.querySelector('.trendFocusText')?.textContent).toContain('当前聚焦：X');
    expect(container.querySelector('.usageMetrics strong')?.textContent).toBe('$225.00');
    expect(xLegend.getAttribute('aria-pressed')).toBe('false');
    expect(xLegend.getAttribute('data-preview')).toBe('true');
    expect(container.querySelector('.trendReset')).toBeNull();

    // Leave returns to the stacked global axis.
    fireEvent.mouseLeave(xLegend);
    expect([...container.querySelectorAll('.usageGraph .gridLine span')].map((el) => el.textContent)).toEqual(defaultLabels);
    expect(bars[0]!.querySelectorAll('i')).toHaveLength(2);
    expect(container.querySelector('.trendFocusText')?.textContent).toContain('全部模型');

    // Pin X by click, leave keeps ceiling 3 and only X appears; tooltip for day 2 only reports $1.50.
    fireEvent.click(xLegend);
    expect(xLegend.getAttribute('aria-pressed')).toBe('true');
    expect(xLegend.getAttribute('data-pinned')).toBe('true');
    expect(container.querySelector('.trendFocusText')?.textContent).toContain('已锁定：X');
    const reset = container.querySelector<HTMLButtonElement>('.trendReset')!;
    expect(reset).toBeTruthy();
    fireEvent.mouseLeave(xLegend);
    expect([...container.querySelectorAll('.usageGraph .gridLine span')].map((el) => el.textContent)).toEqual([
      '$0.75',
      '$1.50',
      '$2.25',
      '$3.00'
    ]);
    fireEvent.click(bars[1]!);
    const tooltip = container.querySelector('[role=tooltip]');
    expect(tooltip?.textContent).toContain('2026-12-17');
    expect(tooltip?.textContent).toContain('$1.50');
    expect(tooltip?.textContent).not.toContain('Y');
    expect(tooltip?.textContent).not.toContain('$50.00');

    // Restore button returns stacked chart.
    fireEvent.click(reset);
    expect(container.querySelector('.trendReset')).toBeNull();
    expect(container.querySelector('.modelLegend button')?.getAttribute('aria-pressed')).toBe('false');
    expect(container.querySelector('.trendFocusText')?.textContent).toContain('全部模型');
    expect(container.querySelectorAll('.usageGraph .gridLine span')[0]?.textContent).toBe('$25.00');

    // Pin again and unlock via Escape.
    fireEvent.click(xLegend);
    expect(container.querySelector('.trendReset')).not.toBeNull();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(container.querySelector('.trendReset')).toBeNull();
    expect(container.querySelector('.trendFocusText')?.textContent).toContain('全部模型');

    // Pin again and unlock by clicking the same legend button again.
    fireEvent.click(xLegend);
    expect(container.querySelector('.trendReset')).not.toBeNull();
    fireEvent.click(xLegend);
    expect(container.querySelector('.trendReset')).toBeNull();
    expect(calls.length).toBe(callsAfterLoad);
  });

  it('allows focusing any model row including the 9th long-tail model and runtimeIssues shows real issues with diagnostics action', async () => {
    const base = makeUsage();
    const extraModels = ['M1', 'M2', 'M3', 'M4', 'M5', 'M6', 'M7', 'M8', 'M9'].map((id, index) => ({
      modelKey: `openai/${id}`,
      modelId: id,
      providerId: 'openai',
      sessions: 1,
      requests: 1,
      totalTokens: 1000 * (index + 1),
      costUsd: 1,
      priced: true
    }));
    const usage = {
      ...base,
      byModel: extraModels,
      series: dates.map((date, day) => ({
        ...base.series[day],
        totalTokens: extraModels.reduce((sum, model) => sum + (day === 0 ? model.totalTokens : 0), 0),
        costUsd: 9,
        byModel: extraModels.map((model) => ({
          modelKey: model.modelKey,
          providerId: model.providerId,
          modelId: model.modelId,
          requests: day === 0 ? 1 : 0,
          totalTokens: day === 0 ? model.totalTokens : 0,
          costUsd: day === 0 ? 1 : 0
        })),
        byProvider: [{ providerId: 'openai', requests: 1, totalTokens: 1, costUsd: 9 }],
        byRuntimeKind: [{ kind: 'codex', requests: 1, totalTokens: 1, costUsd: 9 }]
      }))
    };
    const calls: string[] = [];
    mockFetch(usage, calls);
    renderNode(
      <ctx.Provider value={appBase}>
        <UsageTrend kind="all" />
      </ctx.Provider>
    );
    await waitFor(() => container.querySelectorAll('.usageGraph .dayBar').length === 7);
    const callsAfterLoad = calls.length;
    const metricTabs = [...container.querySelectorAll<HTMLButtonElement>('.plotHeading .seg button')];
    fireEvent.click(metricTabs[1]!);
    const modelRow = [...container.querySelectorAll<HTMLButtonElement>('.breakdown button.breakRow')].find((row) =>
      row.textContent?.includes('M9')
    )!;
    expect(modelRow).toBeTruthy();
    fireEvent.mouseEnter(modelRow);
    expect(calls.length).toBe(callsAfterLoad);
    expect(container.querySelector('.trendFocusText')?.textContent).toContain('当前聚焦：M9');
    // Default total for day 1 is 9 => ceiling 10; focusing M9 max $1 => ceiling 1.
    expect([...container.querySelectorAll('.usageGraph .gridLine span')].map((el) => el.textContent)).toEqual([
      '$0.25',
      '$0.50',
      '$0.75',
      '$1.00'
    ]);
    fireEvent.click(modelRow);
    expect(modelRow.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelectorAll('.usageGraph .dayBar')[0]!.querySelectorAll('i')).toHaveLength(1);
  });

  it('renders the quiet runtimeIssues diagnostic row with real reason and diagnostics navigation', async () => {
    const usage = { ...makeUsage(), series: [], byModel: [], byProvider: [], byRuntimeKind: [], byRole: [], totals: { ...makeUsage().totals, costUsd: 0, totalTokens: 0, sessions: 0, requests: 0, succeeded: 0 } };
    const calls: string[] = [];
    mockFetch(usage, calls);
    const go = vi.fn();
    const rtIssue = {
      runtimeId: 'codex',
      kind: 'codex',
      brand: { name: 'Codex', icons: {} },
      version: '0.0.0',
      executablePath: '/bin/codex',
      installed: false,
      healthy: false,
      issueReason: '已登记的可执行文件路径不可用或探测失败',
      capabilities: { permissionModes: { constraints: {} }, version: { status: 'unsupported' } }
    };
    const app = { ...appBase, rt: [rtIssue], go };
    renderNode(
      <ctx.Provider value={app}>
        <Runtime />
      </ctx.Provider>
    );
    await waitFor(() => container.querySelector('.runtimeIssues') !== null);
    const section = container.querySelector('.runtimeIssues')!;
    expect(section.getAttribute('aria-label')).toBe('运行时异常');
    expect(section.textContent).toContain('Codex');
    expect(section.textContent).toContain('已登记的可执行文件路径不可用或探测失败');
    const diagnose = [...section.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === '查看诊断')!;
    fireEvent.click(diagnose);
    expect(go).toHaveBeenCalledWith('runtimes/codex');
    const recheck = [...section.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === '重新检测')!;
    fireEvent.click(recheck);
    await settle();
    expect(calls.some((path) => path.includes('runtimes/sync'))).toBe(true);
  });

  it('keeps first and last mobile axis labels on a 390px seven-day chart through pin and reset', async () => {
    const originalWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', {
      value: 390,
      writable: true,
      configurable: true
    });
    try {
      mockFetch(makeUsage());
      renderNode(
        <ctx.Provider value={appBase}>
          <UsageTrend kind="all" />
        </ctx.Provider>
      );
      await waitFor(() => container.querySelectorAll('.usageGraph .dayBar').length === 7);
      const labels = () =>
        [...container.querySelectorAll('.usageGraph .axisLabel')].map((el) => el.textContent);
      expect(labels()).toEqual(['12/16', '12/18', '12/20', '12/22']);
      const xLegend = [...container.querySelectorAll<HTMLButtonElement>('.modelLegend button')].find(
        (button) => button.textContent?.includes('X')
      )!;
      expect(xLegend).toBeTruthy();
      fireEvent.click(xLegend);
      expect(labels()).toEqual(['12/16', '12/18', '12/20', '12/22']);
      const reset = container.querySelector<HTMLButtonElement>('.trendReset')!;
      expect(reset).toBeTruthy();
      fireEvent.click(reset);
      expect(labels()).toEqual(['12/16', '12/18', '12/20', '12/22']);
    } finally {
      Object.defineProperty(window, 'innerWidth', {
        value: originalWidth,
        writable: true,
        configurable: true
      });
    }
  });

  it('shows overview issue count and hides duplicate diagnose action on the current diagnostics tab', async () => {
    const usage = {
      ...makeUsage(),
      series: [],
      byModel: [],
      byProvider: [],
      byRuntimeKind: [],
      byRole: [],
      totals: {
        ...makeUsage().totals,
        costUsd: 0,
        totalTokens: 0,
        sessions: 0,
        requests: 0,
        succeeded: 0
      }
    };
    mockFetch(usage);
    const go = vi.fn();
    const rtIssue = {
      runtimeId: 'codex',
      kind: 'codex',
      brand: { name: 'Codex', icons: {} },
      version: '0.0.0',
      executablePath: '/bin/codex',
      installed: false,
      healthy: false,
      issueReason: '已登记的可执行文件路径不可用或探测失败',
      capabilities: { permissionModes: { constraints: {} }, version: { status: 'unsupported' } }
    };
    renderNode(
      <ctx.Provider value={{ ...appBase, rt: [rtIssue], go }}>
        <Runtime key="overview" />
      </ctx.Provider>
    );
    await waitFor(() => container.querySelector('.runtimeIssues') !== null);
    expect(container.textContent).toContain('运行时异常 1');
    const overviewSection = container.querySelector('.runtimeIssues')!;
    const diagnose = [...overviewSection.querySelectorAll<HTMLButtonElement>('button')].find(
      (button) => button.textContent === '查看诊断'
    )!;
    expect(diagnose).toBeTruthy();
    fireEvent.click(diagnose);
    expect(go).toHaveBeenCalledWith('runtimes/codex');

    act(() => {
      flushSync(() => root.render(null));
    });
    renderNode(
      <ctx.Provider value={{ ...appBase, rt: [rtIssue], key: 'codex', seed: { runtimeTab: 3 }, go }}>
        <Runtime key="detail" />
      </ctx.Provider>
    );
    await waitFor(() => container.querySelector('.runtimeIssues') !== null);
    const detailSection = container.querySelector('.runtimeIssues')!;
    expect(
      [...detailSection.querySelectorAll<HTMLButtonElement>('button')].some(
        (button) => button.textContent === '查看诊断'
      )
    ).toBe(false);
    expect(
      [...detailSection.querySelectorAll<HTMLButtonElement>('button')].some(
        (button) => button.textContent === '重新检测'
      )
    ).toBe(true);
  });


  it('keeps runtimeIssueCurrent in the desktop auto grid column and restores its mobile grid area', () => {
    const css = readFileSync(join(import.meta.dirname, '..', 'shared', 'studio.css'), 'utf8').replace(/\s+/g, '');
    const topRuleMatch = /\.runtimeIssueCurrent\{([^}]*)\}/.exec(css);
    expect(topRuleMatch).toBeTruthy();
    expect(topRuleMatch![1]).not.toContain('grid-area:action');
    expect(topRuleMatch![1]).toContain('align-self:center');
    const containerIndex = css.indexOf('@container(max-width:600px){');
    expect(containerIndex).toBeGreaterThanOrEqual(0);
    const containerBlock = css.slice(containerIndex);
    expect(containerBlock).toContain('.runtimeIssueCurrent{grid-area:action;justify-self:center;padding:0}');
  });

});
