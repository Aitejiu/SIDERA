import * as React from 'react';
import { ArrowUpCircle, Clock, RefreshCw } from 'lucide-react';
import type { SkillUpdateItem, SkillUpdateJob } from '../../shared/types';
import { Spinner } from '../../shared/ui';
import { channelLabel, jobStatusLabel } from './skillHelpers';

export interface SkillUpdatesBandProps {
  readonly item: SkillUpdateItem | null;
  readonly busy: boolean;
  readonly onSingleUpdate: (slug: string) => void;
}

export function SkillUpdatesBand(props: SkillUpdatesBandProps): React.ReactElement | null {
  const item = props.item;
  if (!item) return null;
  return (
    <div className="card skill-update-band" data-testid="skill-update-band" data-channel={item.channel}>
      <div className="row between wrap">
        <div className="row wrap">
          <span className="card-title">
            <RefreshCw size={14} aria-hidden="true" />
            4 渠道更新中心
          </span>
          <span className="chip" data-channel={item.channel}>
            {channelLabel(item.channel)}
          </span>
          <span className={`chip ${item.updateAvailable ? 'accent' : 'ok'}`}>
            {item.updateAvailable ? '有可用更新' : '已是最新'}
          </span>
        </div>
        {item.updateAvailable ? (
          <button
            type="button"
            className="btn primary sm"
            disabled={props.busy || item.canOneClickUpdate === false}
            onClick={() => props.onSingleUpdate(item.slug)}
          >
            <ArrowUpCircle size={13} aria-hidden="true" />
            {props.busy ? '更新中…' : '一键更新'}
          </button>
        ) : null}
      </div>
      <div className="row wrap small">
        <span className="mono">
          已安装 {item.installedVersion} → 最新 {item.latestVersion}
        </span>
        <span className="muted">来源：{item.sourceLabel}</span>
        <span className="muted mono" data-channel={item.channel}>
          渠道：{item.channel}
        </span>
        {item.sourceUrl ? <span className="muted mono truncate">{item.sourceUrl}</span> : null}
        {item.sourceDir ? <span className="muted mono truncate">{item.sourceDir}</span> : null}
      </div>
      {item.updateAvailable && item.canOneClickUpdate === false ? (
        <div className="small muted">该来源当前仅可检测，无法在线一键拉取，请手工同步后刷新。</div>
      ) : null}
    </div>
  );
}

export interface SkillJobsCardProps {
  readonly jobs: readonly SkillUpdateJob[];
}

export function SkillJobsCard(props: SkillJobsCardProps): React.ReactElement | null {
  if (props.jobs.length === 0) return null;
  return (
    <div className="card skill-jobs-card" data-testid="skill-update-jobs">
      <div className="card-title">
        <Clock size={14} aria-hidden="true" />
        后台更新回执（{props.jobs.length}）
      </div>
      <div className="skill-jobs-list">
        {props.jobs.slice(0, 12).map((job) => (
          <div
            className={`skill-job-row skill-job-${job.status}`}
            key={job.id}
            data-job-id={job.id}
            data-status={job.status}
          >
            <div className="row between wrap">
              <span className="mono small">{job.slug}</span>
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
                {jobStatusLabel(job)}
              </span>
            </div>
            <div className="row wrap small muted">
              {job.channel ? (
                <span>
                  {channelLabel(job.channel)} · {job.channel}
                </span>
              ) : null}
              {job.previousVersion || job.latestVersion ? (
                <span className="mono">
                  {job.previousVersion ?? '—'} → {job.latestVersion ?? '—'}
                </span>
              ) : null}
              {job.batch ? <span className="chip">批量 {job.batchId ?? ''}</span> : null}
            </div>
            {job.message || job.error ? (
              <span className="small muted">{job.error ?? job.message}</span>
            ) : null}
          </div>
        ))}
      </div>
      {props.jobs.some((job) => job.status === 'queued' || job.status === 'running') ? (
        <Spinner label="后台更新任务执行中，切换页签状态仍会保留…" />
      ) : null}
    </div>
  );
}
