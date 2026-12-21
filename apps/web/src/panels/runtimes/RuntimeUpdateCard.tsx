import * as React from 'react';
import {
  AlertTriangle,
  ArrowUpCircle,
  Clock,
  RefreshCw,
  ShieldAlert
} from 'lucide-react';
import { formatTime } from '../../shared/format';
import type {
  RuntimeCheckUpdatesResponse,
  RuntimeUpdateJob
} from '../../shared/types';
import { RuntimeBadge } from '../../shared/ui';
import { jobStatusText, updateableRuntimeIds } from './runtimeHelpers';

export interface RuntimeUpdateCardProps {
  readonly updateResult: RuntimeCheckUpdatesResponse | null;
  readonly updateError: string | null;
  readonly jobsBusy: boolean;
  readonly onUpgrade: (runtimeIds: readonly string[]) => void;
}

export function RuntimeUpdateCard(props: RuntimeUpdateCardProps): React.ReactElement | null {
  if (props.updateError) {
    return (
      <div className="compat-banner bad" role="alert">
        <AlertTriangle size={15} aria-hidden="true" />
        <div>更新检查失败：{props.updateError}</div>
      </div>
    );
  }
  if (!props.updateResult) return null;
  const driver = props.updateResult.oarDriver;
  const driverStatusText =
    driver.latestVersion === null
      ? driver.error
        ? `离线或检查失败：${driver.error}`
        : '离线或无法访问 npm registry'
      : driver.updateAvailable
        ? '发现新版本，可在仓库受控升级'
        : '已是最新';
  const runtimeEntries = Object.entries(props.updateResult.runtimes);
  const batchIds = updateableRuntimeIds(props.updateResult.runtimes);
  return (
    <div className="update-card" data-testid="runtime-update-result">
      <div className="row between wrap">
        <div className="card-title">
          <RefreshCw size={15} aria-hidden="true" />@botiverse/oar 底层驱动版本
        </div>
        <span
          className={`chip ${
            driver.latestVersion === null
              ? 'warn'
              : driver.updateAvailable
                ? 'accent'
                : 'ok'
          }`}
        >
          {driverStatusText}
        </span>
      </div>
      <div className="update-banner">
        <span>
          已安装版本：<strong className="mono">{driver.installedVersion ?? '未检测到'}</strong>
        </span>
        <span>·</span>
        <span>
          最新版本：<strong className="mono">{driver.latestVersion ?? '—'}</strong>
        </span>
        <span>·</span>
        <span className="small muted">不自动升级，不修改任何包</span>
      </div>
      <div className="row between wrap">
        <div className="section-title">CLI 版本状态</div>
        {batchIds.length > 0 ? (
          <button
            type="button"
            className="btn primary sm"
            aria-label="批量升级可更新项"
            disabled={props.jobsBusy}
            onClick={() => props.onUpgrade(batchIds)}
          >
            <ArrowUpCircle size={13} aria-hidden="true" />
            {props.jobsBusy ? (
              '提交中…'
            ) : (
              <>
                批量升级可更新项 <span aria-hidden="true">({batchIds.length})</span>
              </>
            )}
          </button>
        ) : null}
      </div>
      {runtimeEntries.length === 0 ? (
        <div className="small muted">未发现已安装的 CLI 运行时。</div>
      ) : (
        <div className="update-grid">
          {runtimeEntries.map(([runtimeId, info]) => {
            const externallyManaged = info?.managedExternally === true;
            const canOneClick =
              Boolean(info?.updateAvailable) && !externallyManaged;
            return (
              <div
                className="model-card"
                key={runtimeId}
                data-runtime={runtimeId}
                data-managed-externally={externallyManaged ? 'true' : 'false'}
              >
                <div className="row between wrap">
                  <RuntimeBadge runtimeId={runtimeId} />
                  {info ? (
                    externallyManaged ? (
                      <span className="chip warn">外部包管理器托管</span>
                    ) : (
                      <span className={`chip ${info.updateAvailable ? 'accent' : 'ok'}`}>
                        {info.updateAvailable ? '有可用更新' : '已是最新'}
                      </span>
                    )
                  ) : (
                    <span className="chip">无更新信息</span>
                  )}
                </div>
                {externallyManaged ? (
                  <span className="small muted">
                    已装 {info?.currentVersion ?? '未知'} → 最新{' '}
                    {info?.latestVersion ?? '未知'}（由外部包管理器托管，请用对应包管理器更新）
                  </span>
                ) : (
                  <span className="small muted mono">
                    当前 {info?.currentVersion ?? '未知'} → 最新{' '}
                    {info?.latestVersion ?? '未知'}
                  </span>
                )}
                {externallyManaged && info?.unavailableReason ? (
                  <span className="small muted">原因：{info.unavailableReason}</span>
                ) : null}
                {canOneClick ? (
                  <div className="row wrap">
                    <button
                      type="button"
                      className="btn subtle sm"
                      disabled={props.jobsBusy}
                      onClick={() => props.onUpgrade([runtimeId])}
                    >
                      <ArrowUpCircle size={12} aria-hidden="true" />
                      一键升级
                    </button>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
      <div className="small muted">检查时间：{formatTime(props.updateResult.checkedAt)}</div>
      {batchIds.length === 0 && runtimeEntries.some(([, info]) => info?.managedExternally) ? (
        <div className="small muted">
          <ShieldAlert size={12} aria-hidden="true" /> 外部托管的 CLI 不会被直接改写，请使用对应包管理器升级。
        </div>
      ) : null}
    </div>
  );
}

export interface RuntimeUpdateJobsCardProps {
  readonly jobs: readonly RuntimeUpdateJob[];
}

export function RuntimeUpdateJobsCard(
  props: RuntimeUpdateJobsCardProps
): React.ReactElement | null {
  if (props.jobs.length === 0) return null;
  return (
    <div className="card runtime-update-jobs" data-testid="runtime-update-jobs">
      <div className="card-title">
        <Clock size={15} aria-hidden="true" />
        后台 CLI 升级任务（跨切页持久回执）
      </div>
      <div className="skill-jobs-list">
        {props.jobs.slice(0, 12).map((job) => (
          <div
            className={`skill-job-row runtime-job-${job.status}`}
            key={job.id}
            data-job-id={job.id}
            data-status={job.status}
          >
            <div className="row between wrap">
              <div className="row wrap">
                <RuntimeBadge runtimeId={job.runtimeId} />
                <span
                  className={`chip ${
                    job.status === 'succeeded'
                      ? 'ok'
                      : job.status === 'failed'
                        ? 'bad'
                        : job.status === 'queued' || job.status === 'running'
                          ? 'warn'
                          : ''
                  }`}
                >
                  {jobStatusText(job)}
                </span>
              </div>
              <span className="small muted">{formatTime(job.finishedAt ?? job.startedAt ?? job.queuedAt)}</span>
            </div>
            {job.previousVersion || job.installedVersion ? (
              <span className="small muted mono">
                {job.previousVersion ?? '—'} → {job.installedVersion ?? '—'}
              </span>
            ) : null}
            {job.message || job.reason ? (
              <span className="small muted">{job.message ?? job.reason}</span>
            ) : null}
            {job.reason && job.message && !job.message.includes(job.reason) ? (
              <span className="small muted">原因：{job.reason}</span>
            ) : null}
            {job.output ? (
              <pre className="runtime-job-output">{job.output}</pre>
            ) : null}
          </div>
        ))}
      </div>
    </div>
  );
}
