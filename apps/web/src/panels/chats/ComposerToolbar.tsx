import * as React from 'react';
import { AtSign, Pencil, Square } from 'lucide-react';
import type {
  AgentProfile,
  AutonomyMode,
  RuntimeOverviewEntry
} from '../../shared/types';
import { Avatar, Pick, type PickOption } from '../../shared/ui';
import { ComposerStashMenu } from './ComposerStashMenu';
import { ModelEffortPopover } from './ModelEffortPopover';
import {
  AUTONOMY_PICK_OPTIONS,
  PERMISSION_OPTIONS
} from './useComposerBackend';

export interface ComposerToolbarProps {
  readonly chatId: string | null;
  readonly profileId: string;
  readonly profiles: readonly AgentProfile[];
  readonly runtimeId: string;
  readonly model: string | null;
  readonly effort: string | null;
  readonly runtimes: readonly RuntimeOverviewEntry[];
  readonly running: boolean;
  readonly busy: boolean;
  readonly text: string;
  readonly compactBusy: boolean;
  readonly cwd: string;
  readonly permissionMode: 'full-access' | 'read-only' | 'inherit';
  readonly onPermissionModeChange: (mode: 'full-access' | 'read-only' | 'inherit') => void;
  readonly showAutonomy?: boolean;
  readonly autonomyMode?: AutonomyMode | null;
  readonly onChangeProfile: (profileId: string) => void;
  readonly onChangeAutonomy: (mode: AutonomyMode) => void;
  readonly onSwitchRuntime: (
    runtimeId: string,
    model?: string,
    effort?: string
  ) => Promise<void> | void;
  readonly onResetDefaults?: () => void;
  readonly stash: readonly string[];
  readonly onStash: () => void;
  readonly onRestoreStash: (index: number) => void;
  readonly onClearStash: () => void;
  readonly contextPercent: number;
  readonly onCompact: () => void;
  readonly onSteerClick: () => void;
  readonly onInterrupt: () => void;
  readonly onInsertAt: () => void;
}

export function ComposerToolbar(props: ComposerToolbarProps): React.ReactElement {
  const selectedProfile =
    props.profiles.find((profile) => profile.id === props.profileId) ?? null;
  const profileOptions: readonly PickOption<string>[] = React.useMemo(() => {
    const list: PickOption<string>[] = props.profiles.map((profile) => ({
      value: profile.id,
      label: profile.name,
      description: profile.description
    }));
    if (list.length === 0) list.push({ value: props.profileId, label: props.profileId });
    if (!list.some((option) => option.value === props.profileId)) {
      list.push({ value: props.profileId, label: props.profileId });
    }
    return list;
  }, [props.profiles, props.profileId]);

  return (
    <div className="composer-actions composer-inline-toolbar">
      <div className="composer-agent-control">
        <Avatar
          avatar={selectedProfile?.avatar}
          name={selectedProfile?.name ?? props.profileId}
          size={20}
        />
        <Pick
          ariaLabel="智能体"
          value={props.profileId}
          options={profileOptions}
          disabled={props.running}
          onChange={props.onChangeProfile}
        />
      </div>
      <ModelEffortPopover
        runtimeId={props.runtimeId}
        model={props.model}
        effort={props.effort}
        runtimes={props.runtimes}
        running={props.running}
        hasOverride={Boolean(props.model || props.effort)}
        onSwitchRuntime={props.onSwitchRuntime}
        {...(props.onResetDefaults !== undefined
          ? { onResetDefaults: props.onResetDefaults }
          : {})}
      />
      <Pick
        ariaLabel="权限模式"
        value={props.permissionMode}
        options={PERMISSION_OPTIONS}
        onChange={props.onPermissionModeChange}
      />
      {props.showAutonomy || props.profileId === 'manager' ? (
        <Pick
          ariaLabel="放权模式"
          value={props.autonomyMode ?? 'plan_then_merge_gate'}
          options={AUTONOMY_PICK_OPTIONS}
          onChange={props.onChangeAutonomy}
        />
      ) : null}
      <ComposerStashMenu
        stash={props.stash}
        currentText={props.text}
        onStash={props.onStash}
        onRestore={props.onRestoreStash}
        onClear={props.onClearStash}
      />
      <div
        className="context-usage-ring"
        data-testid="context-usage-ring"
        title={`上下文占用 ${props.contextPercent}%`}
        aria-label={`上下文占用 ${props.contextPercent}%`}
      >
        <span>{props.contextPercent}%</span>
      </div>
      <button
        type="button"
        className="btn ghost sm"
        onClick={props.onCompact}
        disabled={props.compactBusy}
      >
        {props.compactBusy ? '压缩中…' : '/compact'}
      </button>
      {props.running ? (
        <>
          <button
            type="button"
            className="btn ghost sm"
            onClick={props.onSteerClick}
            disabled={props.busy}
          >
            <Pencil size={13} aria-hidden="true" />
            插话 (steer)
          </button>
          <button type="button" className="btn danger sm" onClick={props.onInterrupt}>
            <Square size={12} aria-hidden="true" />
            中断回合
          </button>
        </>
      ) : null}
      <button
        type="button"
        className="btn ghost sm"
        disabled={!props.cwd}
        onClick={props.onInsertAt}
      >
        <AtSign size={13} aria-hidden="true" />
        @ 文件
      </button>
    </div>
  );
}
