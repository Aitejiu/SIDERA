import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  ArrowUp,
  ArrowUpCircle,
  CheckCircle2,
  CircleAlert,
  Clock3,
  Copy,
  LoaderCircle,
  RefreshCw,
  X
} from 'lucide-react';
import { api, askConfirm, clock, notice, run, runtimeEvents, useApp, type Row } from './core';

export type SkillUpdateJob = Row & {
  jobId: string;
  resourceId: string;
  name: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed';
};

type State = {
  items: Record<string, Row>;
  jobs: SkillUpdateJob[];
  pending: string[];
  errors: Record<string, string>;
  checking: boolean;
  failed: boolean;
  loaded: boolean;
};

let state: State = {
  items: {},
  jobs: [],
  pending: [],
  errors: {},
  checking: false,
  failed: false,
  loaded: false
};
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};
const snapshot = () => state;
const completed = new Set<string>();

function publish(change: Partial<State>) {
  if (change.jobs) {
    for (const job of change.jobs) {
      if (job.status !== 'succeeded' || completed.has(job.jobId)) continue;
      completed.add(job.jobId);
      if (state.loaded) {
        notice(
          job.name +
            (job.updated
              ? ' 已更新至 ' + (job.currentVersion || job.targetVersion || '最新版本')
              : ' 已是最新')
        );
      }
    }
  }
  state = { ...state, ...change };
  listeners.forEach((fn) => fn());
}

const isActive = (j: SkillUpdateJob) => j.status === 'queued' || j.status === 'running';
const isBusy = (id: string) =>
  state.pending.includes(id) || state.jobs.some((j) => isActive(j) && j.resourceId === id);
const uniqueJobs = (jobs: SkillUpdateJob[]) =>
  Array.from(new Map(jobs.map((j) => [j.jobId, j])).values());

let timer: number | undefined;
let again = false;
let againForce = false;
let started = false;
let lastObservedIds = '';
let refreshCatalog: (() => Promise<void>) | undefined;

async function readUpdates(force = false) {
  window.clearTimeout(timer);
  if (state.checking) {
    again = true;
    againForce = againForce || force;
    return;
  }
  publish({ checking: true });
  try {
    const { items = {}, jobs = {} } = await api('skills/updates?refresh=' + (force ? 1 : 0));
    const next = uniqueJobs(Object.values<SkillUpdateJob>(jobs));
    const newlySucceeded = next.some(
      (j) =>
        j.status === 'succeeded' &&
        !state.jobs.some((old) => old.jobId === j.jobId && old.status === 'succeeded')
    );
    const wasLoaded = state.loaded;
    publish({ items, jobs: next, failed: false, loaded: true });
    if (newlySucceeded && wasLoaded && refreshCatalog) void run(refreshCatalog);
  } catch {
    publish({ failed: true });
  } finally {
    publish({ checking: false });
    if (again) {
      const nextForce = againForce;
      again = false;
      againForce = false;
      void readUpdates(nextForce);
    } else if (state.pending.length || state.jobs.some(isActive)) {
      timer = window.setTimeout(() => void readUpdates(false), 1800);
    }
  }
}

function observe(ids: string, hasSkills: boolean, refresh: () => Promise<void>) {
  refreshCatalog = refresh;
  if (!started && typeof EventSource === 'function') {
    started = true;
    const events = runtimeEvents();
    events.addEventListener('catalog.changed', (event: Event) => {
      try {
        const data = JSON.parse((event as MessageEvent).data);
        if (data?.resource === 'resources') void readUpdates(false);
      } catch {
        // Ignore malformed SSE payloads.
      }
    });
    let connected = false;
    events.addEventListener('open', () => {
      if (connected) void readUpdates(false);
      connected = true;
    });
  }
  if (!hasSkills && !state.jobs.some(isActive)) return;
  if (lastObservedIds === ids && (state.loaded || state.checking)) return;
  lastObservedIds = ids;
  void readUpdates(false);
}

async function submit(
  ids: string[],
  single: boolean,
  refresh: () => Promise<void>
) {
  if (!ids.length || ids.some(isBusy)) return;
  const errors = { ...state.errors };
  ids.forEach((id) => delete errors[id]);
  publish({ pending: [...state.pending, ...ids], errors });
  window.clearTimeout(timer);
  timer = window.setTimeout(() => void readUpdates(false), 1800);
  const id = ids[0];
  try {
    if (single) {
      const job = await api('skills/' + id + '/update', {});
      if (job?.jobId) {
        publish({
          jobs: uniqueJobs([...state.jobs.filter((j) => j.resourceId !== id), job]),
          loaded: true
        });
      }
      if (job?.status === 'succeeded') await refresh();
    } else {
      const { jobs = [] } = await api('skills/updates/batch', { resourceIds: ids });
      publish({
        jobs: uniqueJobs([...state.jobs.filter((j) => !ids.includes(j.resourceId)), ...jobs])
      });
      if (!jobs.length) notice('没有可更新的技能');
    }
  } catch (e: any) {
    const message =
      e?.status === 409
        ? '该技能正在更新中或暂不支持在线更新。'
        : e?.message || '技能更新未完成，请稍后重试。';
    publish({ errors: { ...state.errors, [single ? id : 'batch']: message } });
    notice(message);
  } finally {
    publish({ pending: state.pending.filter((i) => !ids.includes(i)) });
    void readUpdates(false);
  }
}

export function useSkillUpdates(skills: Row[], enabled = true) {
  const { refresh } = useApp();
  const { items, checking, failed, jobs, errors } = useSyncExternalStore(subscribe, snapshot);
  const activeSkills = enabled ? skills.filter((x) => !x.archived) : [];
  const ids = activeSkills.map((x) => x.resourceId + ':' + x.revision).join(',');

  useEffect(() => {
    if (!enabled) return;
    observe(ids, activeSkills.length > 0, refresh);
  }, [enabled, ids, activeSkills.length, refresh]);

  const item = (id?: string) => (id ? items[id] : undefined);
  const targets = activeSkills.filter(
    ({ resourceId: id }) => item(id)?.updateAvailable && item(id)?.canOneClickUpdate && !isBusy(id)
  );
  const count = targets.length;

  const runBatch = async () => {
    const ok = await askConfirm({
      title: '批量更新 ' + count + ' 个技能？',
      description: '同一来源仓库的技能将依次更新，所有已挂载该技能的活跃智能体将自动推进到最新修订。',
      action: '开始更新',
      detail: (
        <div className="versionList">
          {targets.map((x) => {
            const info = item(x.resourceId);
            return (
              <div key={x.resourceId} className="line">
                <b className="grow">{x.name}</b>
                <code>
                  {info?.installedVersion} → {info?.latestVersion}
                </code>
              </div>
            );
          })}
        </div>
      )
    });
    if (!ok) return;
    publish({ errors: { ...state.errors, batch: '' } });
    void submit(
      targets.map((x) => x.resourceId),
      false,
      refresh
    );
  };

  const update = async (info: Row) => {
    const isHostSync =
      info.strategy === 'host_directory' || info.strategy === 'cli_coupled';
    const ok = await askConfirm({
      title: (isHostSync ? '同步 ' : '更新 ') + info.name + ' 技能？',
      action: isHostSync ? '立即同步' : '立即更新',
      description: info.latestVersion
        ? info.installedVersion + ' → ' + info.latestVersion + '，不会修改本机原始技能目录。'
        : '将从来源通道拉取最新版本并写入工作台修订库。',
      detail: info.displayCommand ? <pre>{info.displayCommand}</pre> : undefined
    });
    if (ok) void submit([info.resourceId], true, refresh);
  };

  return {
    item,
    count,
    checking,
    failed,
    update,
    errors,
    busy: isBusy,
    jobs,
    refreshNow: (force = false) => readUpdates(force),
    button: enabled ? (
      <button
        type="button"
        className="border"
        disabled={checking || !activeSkills.length}
        onClick={() => void readUpdates(true)}
      >
        <RefreshCw className={checking ? 'spin' : ''} />
        {checking ? '检查中…' : '检查更新'}
      </button>
    ) : null,
    batch:
      enabled && count > 0 ? (
        <button
          type="button"
          className="primary"
          disabled={failed}
          onClick={() => void runBatch()}
        >
          <ArrowUp />
          全部更新 ({count})
        </button>
      ) : null
  };
}

const stripAnsi = (s: string) =>
  s.replace(/\x1b\[[\d;?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07]*\x07/g, '');

function CopyUpgrade({ command }: { command: string }) {
  return (
    <button
      type="button"
      className="copyUpgrade"
      title={command}
      onClick={() =>
        run(async () => {
          await navigator.clipboard.writeText(command);
          notice('升级命令已复制');
        })
      }
    >
      <Copy />
      复制终端升级命令
    </button>
  );
}

const statusLabels: Record<SkillUpdateJob['status'], string> = {
  queued: '排队中…',
  running: '正在更新…',
  failed: '更新失败',
  succeeded: '更新完成'
};
const dismissKey = 'astra:dismissed-skill-update-jobs';

function dismissed(): string[] {
  return JSON.parse(localStorage.getItem(dismissKey) || '[]');
}

function markRead(id: string) {
  const ids = dismissed();
  if (!ids.includes(id)) localStorage.setItem(dismissKey, JSON.stringify([...ids, id]));
}

export function SkillUpdateReceipts({ jobs, id }: { jobs: SkillUpdateJob[]; id?: string }) {
  const shown = jobs
    .filter((j) => !id || j.resourceId === id)
    .sort(
      (a, b) =>
        Number(isActive(b)) - Number(isActive(a)) ||
        (b.queuedAt || '').localeCompare(a.queuedAt || '')
    );
  return (
    <div className="updateQueue" aria-live="polite">
      {shown.map((j) => (
        <SkillReceipt key={j.jobId} job={j} />
      ))}
    </div>
  );
}

function SkillReceipt({ job: j }: { job: SkillUpdateJob }) {
  const details = useRef<HTMLDetailsElement>(null);
  const [hidden, hide] = useState(() => dismissed().includes(j.jobId));
  const [expanded, expand] = useState(false);
  const success = j.status === 'succeeded';
  const id = j.jobId;

  useEffect(() => {
    if (dismissed().includes(id)) {
      hide(true);
      return;
    }
    if (success) return () => markRead(id);
  }, [id, success]);

  useEffect(() => {
    if (!success || hidden || expanded) return;
    const timeout = window.setTimeout(() => {
      if (!details.current?.open) {
        markRead(id);
        hide(true);
      }
    }, 12000);
    return () => window.clearTimeout(timeout);
  }, [id, success, hidden, expanded]);

  if (hidden && !isActive(j)) return null;
  const Icon = {
    queued: Clock3,
    running: LoaderCircle,
    failed: CircleAlert,
    succeeded: CheckCircle2
  }[j.status];
  const end = j.currentVersion || j.targetVersion;
  const syncedRoles = j.updatedRoleIds?.length ?? 0;

  return (
    <div className="updateReceipt">
      <details
        className={j.status}
        ref={details}
        onToggle={(e) => expand(e.currentTarget.open)}
      >
        <summary>
          <Icon className={j.status === 'running' ? 'spin' : ''} />
          <b>{j.name}</b>{' '}
          <span className="receiptVersion">
            {j.previousVersion}
            {end && end !== j.previousVersion ? ' → ' + end : ''}
          </span>
          <span>
            {j.strategyLabel} · {statusLabels[j.status]}
          </span>
          {syncedRoles > 0 && <span>已同步 {syncedRoles} 个智能体</span>}
        </summary>
        {j.errorMessage && <p role="alert">{j.errorMessage}</p>}
        {j.status === 'failed' && j.displayCommand && <CopyUpgrade command={j.displayCommand} />}
        {j.outputSummary ? (
          <pre>{stripAnsi(j.outputSummary)}</pre>
        ) : (
          <small>{j.displayCommand || j.strategyLabel}</small>
        )}
      </details>
      {!isActive(j) && (
        <button
          type="button"
          className="icon"
          aria-label="关闭更新提示"
          title="关闭更新提示"
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            markRead(id);
            hide(true);
          }}
        >
          <X />
        </button>
      )}
    </div>
  );
}

export function SkillUpdatesBand({
  updates,
  id
}: {
  updates: ReturnType<typeof useSkillUpdates>;
  id: string;
}) {
  const x = updates.item(id);
  const error = updates.errors[id];
  const busy = updates.busy(id);
  const isHostSync = x?.strategy === 'host_directory' || x?.strategy === 'cli_coupled';
  const label = !x
    ? ''
    : x.status === 'update_available'
      ? isHostSync
        ? '本机有新版'
        : '发现新版本'
      : x.status === 'check_failed'
        ? '检查失败，请稍后重试'
        : x.strategy === 'local_created'
          ? '本地自建'
          : '已是最新';
  const canUpdate = Boolean(x?.canOneClickUpdate && x?.updateAvailable);
  const queued = updates.jobs.some((j) => j.resourceId === id && j.status === 'queued');

  return (
    <div
      className={
        'versionBand skillUpdatesBand' + (x?.status === 'check_failed' ? ' failed' : '')
      }
    >
      {x ? (
        <div className="line wrap">
          {x.updateAvailable ? (
            <ArrowUpCircle />
          ) : x.status === 'up_to_date' ? (
            <CheckCircle2 />
          ) : (
            <CircleAlert />
          )}
          <div className="grow">
            <div className="line wrap skillUpdatesTitle">
              <b>{label}</b>
              <span className="chip skillChannelChip">{x.strategyLabel}</span>
              {x.updateAvailable && x.latestVersion ? (
                <span className="receiptVersion">
                  {x.installedVersion} → {x.latestVersion}
                </span>
              ) : (
                x.installedVersion && <span className="receiptVersion">{x.installedVersion}</span>
              )}
            </div>
            <small>
              {[x.sourceLabel, x.checkedAt && clock(x.checkedAt) + ' 检查', x.reason]
                .filter(Boolean)
                .join(' · ')}
            </small>
          </div>
          {canUpdate && (
            <button
              type="button"
              className="primary"
              disabled={busy}
              onClick={() => void updates.update(x)}
            >
              {busy ? (
                <>
                  <LoaderCircle className="spin" />
                  {queued ? '排队中…' : '正在更新…'}
                </>
              ) : isHostSync ? (
                '一键同步'
              ) : (
                '一键更新'
              )}
            </button>
          )}
        </div>
      ) : (
        <small>{updates.failed ? '技能更新检查失败，请重试' : '正在检测技能来源与版本…'}</small>
      )}
      {error && <p role="alert">{error}</p>}
      {x?.displayCommand &&
        (error || x.updateAvailable || x.status === 'check_failed' || x.strategy === 'cli_coupled') && (
          <CopyUpgrade command={x.displayCommand} />
        )}
      <SkillUpdateReceipts jobs={updates.jobs} id={id} />
    </div>
  );
}
