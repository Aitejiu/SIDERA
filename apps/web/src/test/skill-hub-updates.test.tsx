// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let container: HTMLDivElement;
let root: Root;

function findButton(label: string, scope: ParentNode = document.body): HTMLButtonElement | undefined {
  return Array.from(scope.querySelectorAll<HTMLButtonElement>('button')).find((btn) =>
    btn.textContent?.includes(label)
  );
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify({ data }), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function loadModules() {
  vi.resetModules();
  const [core, StudioMod, RoleEditorMod, UpdatesMod, SkillUpdatesMod, ContextMod, ScanSkillsMod] =
    await Promise.all([
      import('../shared/core'),
      import('../shell/StudioRouter'),
      import('../panels/roles/RoleEditor'),
      import('../panels/runtimes/Updates'),
      import('../panels/skills/SkillUpdates'),
      import('../shared/ContextMenu'),
      import('../panels/skills/ScanSkillsModal')
    ]);
  return { core, StudioMod, RoleEditorMod, UpdatesMod, SkillUpdatesMod, ContextMod, ScanSkillsMod };
}

beforeEach(() => {
  localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  Element.prototype.scrollIntoView = () => undefined;
});

afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  document.body.innerHTML = '';
  localStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('C1 Task 3: static redlines & CSS spinner rules', () => {
  it('defines .spin keyframes with prefers-reduced-motion and satisfies static UI redlines', () => {
    const dir = import.meta.dirname;
    const css = readFileSync(join(dir, '..', 'shared', 'studio.css'), 'utf8');
    expect(css).toMatch(/\.spin\s*\{[^}]*animation:\s*studioSpin\s+1\.1s\s+linear\s+infinite/);
    expect(css).toMatch(/@keyframes\s+studioSpin\s*\{[^}]*rotate\(360deg\)/);
    expect(css).toMatch(
      /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*\.spin\s*\{[^}]*animation:\s*none/
    );
    expect(css).toMatch(/\.skillImportRow/);

    const personalPath = new RegExp(`/${'Users'}/${'aitejiu'}`, 'i');
    for (const file of ['../panels/runtimes/Updates.tsx', '../panels/skills/SkillUpdates.tsx', '../panels/roles/RoleEditor.tsx', '../panels/roles/RolesPanel.tsx', '../panels/skills/SkillsPanel.tsx', '../panels/skills/SkillDetail.tsx', '../panels/skills/NewSkillModal.tsx', '../panels/skills/ScanSkillsModal.tsx', '../shared/studio.css']) {
      const content = readFileSync(join(dir, file), 'utf8');
      expect(content, `${file} native select`).not.toMatch(/<select[\s>]/i);
      expect(content, `${file} native dialog`).not.toMatch(/\bwindow\.(confirm|alert|prompt)\b/);
      expect(content, `${file} transition all`).not.toMatch(/transition\s*:\s*all\b/i);
      expect(content, `${file} personal path`).not.toMatch(personalPath);
    }
  });
});

describe('C1 Task 3: runtime & skill spinner classes in Updates.tsx', () => {
  it('adds .spin to RefreshCw while checking and to LoaderCircle only when receipt status is running', async () => {
    const { core, UpdatesMod } = await loadModules();
    vi.stubGlobal('EventSource', EventTarget);
    let resolveFetch!: (res: Response) => void;
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            resolveFetch = resolve;
          })
      )
    );

    const rt = [
      { runtimeId: 'rt-1', kind: 'codex', version: '1.0.0', brand: { name: 'Codex' } }
    ];
    function Probe() {
      const updates = UpdatesMod.useUpdates(rt);
      return <div>{updates.button}</div>;
    }

    flushSync(() =>
      root.render(
        <core.ctx.Provider value={{ rt, refresh: vi.fn(), go: vi.fn() }}>
          <Probe />
          <UpdatesMod.Receipts
            jobs={[
              { jobId: 'r', runtimeId: 'rt-1', kind: 'codex', status: 'running', previousVersion: '1.0', migratedRuntimeConfigIds: [], queuedAt: '2026-12-15T00:00:00Z', strategyLabel: 'npm' },
              { jobId: 'q', runtimeId: 'rt-1', kind: 'codex', status: 'queued', previousVersion: '1.0', migratedRuntimeConfigIds: [], queuedAt: '2026-12-15T00:00:00Z', strategyLabel: 'npm' },
              { jobId: 's', runtimeId: 'rt-1', kind: 'codex', status: 'succeeded', previousVersion: '1.0', migratedRuntimeConfigIds: [], queuedAt: '2026-12-15T00:00:00Z', strategyLabel: 'npm' },
              { jobId: 'f', runtimeId: 'rt-1', kind: 'codex', status: 'failed', previousVersion: '1.0', migratedRuntimeConfigIds: [], queuedAt: '2026-12-15T00:00:00Z', strategyLabel: 'npm' }
            ]}
          />
        </core.ctx.Provider>
      )
    );

    expect(container.querySelector('.running summary svg')?.getAttribute('class')).toContain('spin');
    expect(container.querySelector('.queued summary svg')?.getAttribute('class') ?? '').not.toContain('spin');
    expect(container.querySelector('.succeeded summary svg')?.getAttribute('class') ?? '').not.toContain('spin');
    expect(container.querySelector('.failed summary svg')?.getAttribute('class') ?? '').not.toContain('spin');

    await vi.waitFor(() => {
      const btn = findButton('检查中', container);
      expect(btn).toBeDefined();
      expect(btn!.querySelector('svg')?.getAttribute('class')).toContain('spin');
    });

    resolveFetch(jsonResponse({ items: {}, jobs: {} }));
    await vi.waitFor(() => {
      const btn = findButton('检查更新', container);
      expect(btn).toBeDefined();
      expect(btn!.querySelector('svg')?.getAttribute('class') ?? '').not.toContain('spin');
    });
  });
});

describe('C1 Task 3: /skills update hub, empty state, ScanSkills & Editor inline import', () => {
  it('renders both primary 从本机导入技能 and 新建技能 on empty /skills without querying updates', async () => {
    const { core, StudioMod, ContextMod } = await loadModules();
    const fetchMock = vi.fn(async (url: RequestInfo | URL) => {
      if (String(url) === '/api/skills/host-discovered') return jsonResponse([]);
      throw new Error(`Unexpected fetch ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    function Harness() {
      const [popup, pop] = useState<any>(null);
      return (
        <core.ctx.Provider
          value={{
            section: 'skills',
            key: undefined,
            seed: {},
            roles: [],
            res: [],
            configs: [],
            rt: [],
            prefs: {},
            keys: [],
            chats: [],
            go: vi.fn(),
            pop,
            close: () => pop(null),
            refresh: vi.fn().mockResolvedValue(undefined),
            fresh: vi.fn()
          }}
        >
          <StudioMod.Studio />
          <ContextMod.ContextHost />
          <core.ConfirmHost />
          {popup}
        </core.ctx.Provider>
      );
    }

    flushSync(() => root.render(<Harness />));
    await settle();
    expect(fetchMock).not.toHaveBeenCalled();

    const importBtn = findButton('从本机导入技能', container);
    const createBtn = findButton('新建技能', container);
    expect(importBtn).toBeDefined();
    expect(importBtn!.className).toContain('primary');
    expect(createBtn).toBeDefined();

    flushSync(() => importBtn!.click());
    await settle();
    expect(document.body.querySelector('[role="dialog"]')?.getAttribute('aria-label')).toBe(
      '从本机导入技能'
    );
  });

  it('shows header actions, shelf 可更新 badges, SkillUpdatesBand channel/version, and triggers single & batch updates', async () => {
    const { core, StudioMod, ContextMod } = await loadModules();
    const skills = [
      {
        resourceId: 'sk-gh',
        kind: 'skill',
        name: 'design-md',
        description: 'Design skill',
        revision: 2,
        archived: false,
        configuration: { importedFromHost: true, skillSlug: 'design-md', sources: ['agents'] },
        package: { files: [{ path: 'SKILL.md' }], totalBytes: 42 }
      },
      {
        resourceId: 'sk-host',
        kind: 'skill',
        name: 'host-skill',
        description: 'Host skill',
        revision: 1,
        archived: false,
        configuration: { importedFromHost: true, skillSlug: 'host-skill', sources: ['agents'] },
        package: { files: [{ path: 'SKILL.md' }], totalBytes: 20 }
      },
      {
        resourceId: 'sk-local',
        kind: 'skill',
        name: 'custom-skill',
        description: 'Local',
        revision: 1,
        archived: false,
        configuration: {},
        package: { files: [{ path: 'SKILL.md' }], totalBytes: 12 }
      }
    ];

    const calls: Array<{ url: string; method: string; body?: any }> = [];
    const updatesPayload = {
      items: {
        'sk-gh': {
          resourceId: 'sk-gh',
          name: 'design-md',
          skillSlug: 'design-md',
          installedVersion: '1111111',
          latestVersion: '3333333',
          status: 'update_available',
          updateAvailable: true,
          canOneClickUpdate: true,
          strategy: 'github',
          strategyLabel: 'GitHub 技能源',
          sourceLabel: 'acme/skills',
          displayCommand: 'npx skills update design-md',
          reason: null,
          checkedAt: '2026-12-15T12:00:00.000Z'
        },
        'sk-host': {
          resourceId: 'sk-host',
          name: 'host-skill',
          skillSlug: 'host-skill',
          installedVersion: '库内 r1',
          latestVersion: '本机新版',
          status: 'update_available',
          updateAvailable: true,
          canOneClickUpdate: true,
          strategy: 'host_directory',
          strategyLabel: '本机技能目录',
          sourceLabel: 'agents',
          displayCommand: null,
          reason: null,
          checkedAt: '2026-12-15T12:00:00.000Z'
        },
        'sk-local': {
          resourceId: 'sk-local',
          name: 'custom-skill',
          skillSlug: 'custom-skill',
          installedVersion: 'r1',
          latestVersion: 'r1',
          status: 'up_to_date',
          updateAvailable: false,
          canOneClickUpdate: false,
          strategy: 'local_created',
          strategyLabel: '本地自建',
          sourceLabel: '本地自建',
          displayCommand: null,
          reason: null,
          checkedAt: '2026-12-15T12:00:00.000Z'
        }
      },
      jobs: {},
      checkedAt: '2026-12-15T12:00:00.000Z',
      cached: false
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (url.startsWith('/api/skills/updates?')) return jsonResponse(updatesPayload);
      if (url.includes('/package?revision=')) {
        return jsonResponse({ files: [{ path: 'SKILL.md', encoding: 'utf8', content: '# body' }] });
      }
      if (url === '/api/skills/sk-gh/update' && method === 'POST') {
        const job = {
          jobId: 'job-gh',
          resourceId: 'sk-gh',
          name: 'design-md',
          status: 'succeeded',
          strategy: 'github',
          strategyLabel: 'GitHub 技能源',
          previousVersion: '1111111',
          currentVersion: '3333333',
          updated: true,
          updatedRoleIds: ['role-1'],
          outputSummary: 'done',
          queuedAt: '2026-12-15T12:00:01.000Z'
        };
        updatesPayload.jobs = { 'sk-gh': job };
        return jsonResponse(job);
      }
      if (url === '/api/skills/updates/batch' && method === 'POST') {
        return jsonResponse({ jobs: [] });
      }
      throw new Error(`Unexpected fetch ${method} ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    const refresh = vi.fn().mockResolvedValue(undefined);

    function Harness() {
      const [popup, pop] = useState<any>(null);
      return (
        <core.ctx.Provider
          value={{
            section: 'skills',
            key: 'sk-gh',
            seed: {},
            roles: [],
            res: skills,
            configs: [],
            rt: [],
            prefs: {},
            keys: [],
            chats: [],
            go: vi.fn(),
            pop,
            close: () => pop(null),
            refresh,
            fresh: vi.fn()
          }}
        >
          <StudioMod.Studio />
          <ContextMod.ContextHost />
          <core.ConfirmHost />
          {popup}
        </core.ctx.Provider>
      );
    }

    flushSync(() => root.render(<Harness />));
    await vi.waitFor(() => {
      expect(container.textContent).toContain('GitHub 技能源');
      expect(container.textContent).toContain('1111111 → 3333333');
    });

    const heading = container.querySelector('.studio .heading')!;
    expect(findButton('从本机导入', heading)?.className).toContain('border');
    expect(findButton('检查更新', heading)).toBeDefined();
    expect(findButton('全部更新 (2)', heading)).toBeDefined();
    expect(findButton('分配给智能体', heading)).toBeDefined();

    const badges = Array.from(container.querySelectorAll('.shelfItem .brandUpdate')).map(
      (el) => el.textContent
    );
    expect(badges).toEqual(['可更新', '可更新']);

    // Single update
    flushSync(() => findButton('一键更新', container)!.click());
    const confirmSingle = findButton('立即更新', document.body);
    expect(confirmSingle).toBeDefined();
    flushSync(() => confirmSingle!.click());
    await vi.waitFor(() => {
      expect(calls.some((c) => c.url === '/api/skills/sk-gh/update' && c.method === 'POST')).toBe(
        true
      );
      expect(container.textContent).toContain('已同步 1 个智能体');
    });

    // Batch update
    flushSync(() => findButton('全部更新 (2)', heading)!.click());
    const confirmBatch = findButton('开始更新', document.body);
    expect(confirmBatch).toBeDefined();
    flushSync(() => confirmBatch!.click());
    await vi.waitFor(() => {
      expect(
        calls.find((c) => c.url === '/api/skills/updates/batch' && c.method === 'POST')?.body
      ).toEqual({ resourceIds: ['sk-gh', 'sk-host'] });
    });
  });

  it('supports ScanSkills quick-select, choiceRow line, toast, and inline import inside Editor without losing draft', async () => {
    const { core, RoleEditorMod, ScanSkillsMod } = await loadModules();
    const notices: string[] = [];
    const onNotice = (e: Event) => notices.push((e as CustomEvent).detail);
    window.addEventListener('notice', onNotice);

    const discovered = [
      { key: 'k-new-1', name: 'alpha', description: 'a', sources: ['agents'], fileCount: 2, importable: true, status: 'new' },
      { key: 'k-new-2', name: 'beta', description: 'b', sources: ['codex'], fileCount: 1, importable: true, status: 'new' },
      { key: 'k-upd-1', name: 'gamma', description: 'g', sources: ['agents'], fileCount: 3, importable: true, status: 'update_available' },
      { key: 'k-bad', name: 'broken', description: 'x', sources: ['agents'], fileCount: 0, importable: false, status: 'new' }
    ];
    let postedKeys: string[] | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/skills/host-discovered') return jsonResponse(discovered);
        if (url === '/api/skills/import-host' && init?.method === 'POST') {
          postedKeys = JSON.parse(String(init.body)).keys;
          return jsonResponse({ imported: postedKeys?.map((k) => ({ resourceId: k })) ?? [] });
        }
        return jsonResponse({});
      })
    );
    const refresh = vi.fn().mockResolvedValue(undefined);

    try {
      flushSync(() =>
        root.render(
          <core.ctx.Provider
            value={{
              section: 'roles',
              roles: [],
              res: [],
              configs: [],
              rt: [],
              prefs: {},
              keys: [],
              chats: [],
              go: vi.fn(),
              pop: vi.fn(),
              close: vi.fn(),
              refresh,
              fresh: vi.fn()
            }}
          >
            <RoleEditorMod.Editor renderScanSkills={(props: any) => <ScanSkillsMod.ScanSkills {...props} />} />
          </core.ctx.Provider>
        )
      );

      // Type a draft name in the New Agent modal
      const nameInput = document.body.querySelector<HTMLInputElement>('input[placeholder="智能体名称"]')!;
      flushSync(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(nameInput, '临时角色');
        nameInput.dispatchEvent(new Event('input', { bubbles: true }));
      });

      // Switch to 技能 tab and open inline import
      const skillTab = Array.from(document.body.querySelectorAll<HTMLButtonElement>('.tabs button')).find(
        (b) => b.textContent?.startsWith('技能')
      )!;
      flushSync(() => skillTab.click());
      const inlineImport = findButton('从本机导入技能', document.body)!;
      expect(inlineImport).toBeDefined();
      flushSync(() => inlineImport.click());
      await settle();

      const dialogs = document.body.querySelectorAll<HTMLElement>('[role="dialog"]');
      expect(dialogs).toHaveLength(2); // New Agent modal remains open underneath!
      const scanDialog = dialogs[1]!;
      expect(scanDialog.getAttribute('aria-label')).toBe('从本机导入技能');

      const rows = scanDialog.querySelectorAll('label.choiceRow.line.skillImportRow');
      expect(rows).toHaveLength(4);
      expect(scanDialog.textContent).toContain('不可导入');

      flushSync(() => findButton('全选新发现 (2)', scanDialog)!.click());
      expect(scanDialog.textContent).toContain('已选 2 项');
      flushSync(() => findButton('全选可更新 (1)', scanDialog)!.click());
      expect(scanDialog.textContent).toContain('已选 3 项');
      flushSync(() => findButton('清空选择', scanDialog)!.click());
      expect(scanDialog.textContent).toContain('已选 0 项');
      flushSync(() => findButton('全选新发现 (2)', scanDialog)!.click());

      flushSync(() => findButton('导入所选', scanDialog)!.click());
      await settle();

      expect(postedKeys).toEqual(['k-new-1', 'k-new-2']);
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(notices.some((n) => n.includes('已导入 2 个技能'))).toBe(true);

      // New Agent modal still open with preserved draft name
      expect(document.body.querySelectorAll('[role="dialog"]')).toHaveLength(1);
      const generalTab = Array.from(document.body.querySelectorAll<HTMLButtonElement>('.tabs button')).find(
        (b) => b.textContent?.includes('通用与模型')
      )!;
      flushSync(() => generalTab.click());
      expect(
        document.body.querySelector<HTMLInputElement>('input[placeholder="智能体名称"]')?.value
      ).toBe('临时角色');
    } finally {
      window.removeEventListener('notice', onNotice);
    }
  });

  it('auto-dismisses collapsed succeeded skill receipts after 12s while keeping open logs and failed receipts', async () => {
    const { SkillUpdatesMod } = await loadModules();
    vi.useFakeTimers();
    const jobs = [
      { jobId: 'sk-run', resourceId: 's1', name: 'run-skill', status: 'running', strategyLabel: 'GitHub 技能源', previousVersion: '1111111', updatedRoleIds: [], queuedAt: '2026-12-15T00:00:00Z' },
      { jobId: 'sk-ok', resourceId: 's2', name: 'ok-skill', status: 'succeeded', strategyLabel: 'GitHub 技能源', previousVersion: '1111111', currentVersion: '2222222', updated: true, updatedRoleIds: ['r1', 'r2'], queuedAt: '2026-12-15T00:00:00Z' },
      { jobId: 'sk-fail', resourceId: 's3', name: 'fail-skill', status: 'failed', strategyLabel: 'Well-Known 制品源', previousVersion: 'sha256:0000', errorMessage: 'SHA-256 校验失败', displayCommand: 'npx skills update fail-skill', updatedRoleIds: [], queuedAt: '2026-12-15T00:00:00Z' }
    ] as any[];

    flushSync(() => root.render(<SkillUpdatesMod.SkillUpdateReceipts jobs={jobs} />));
    expect(container.querySelector('.running summary svg')?.getAttribute('class')).toContain('spin');
    expect(container.textContent).toContain('已同步 2 个智能体');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('SHA-256');
    expect(findButton('复制终端升级命令', container)).toBeDefined();

    const okDetails = container.querySelector<HTMLDetailsElement>('.succeeded')!;
    flushSync(() => {
      okDetails.open = true;
      okDetails.dispatchEvent(new Event('toggle'));
    });
    flushSync(() => vi.advanceTimersByTime(15000));
    expect(container.contains(okDetails)).toBe(true);

    flushSync(() => {
      okDetails.open = false;
      okDetails.dispatchEvent(new Event('toggle'));
    });
    flushSync(() => vi.advanceTimersByTime(11999));
    expect(container.contains(okDetails)).toBe(true);
    flushSync(() => vi.advanceTimersByTime(1));
    expect(container.contains(okDetails)).toBe(false);
    expect(container.querySelector('.failed')).not.toBeNull();
  });
});
