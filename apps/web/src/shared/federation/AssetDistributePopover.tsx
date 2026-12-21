import * as React from 'react';
import { Share2 } from 'lucide-react';
import { apiRequest, errorMessage } from '../api';
import type { FederationDistributeResponse } from '../types';
import { useFederation } from './FederationContext';

export interface AssetDistributePopoverProps {
  readonly kind: 'role' | 'skill';
  readonly id: string;
  readonly label?: string;
  readonly onDistributed?: () => void;
}

export function AssetDistributePopover(
  props: AssetDistributePopoverProps
): React.ReactElement | null {
  const federation = useFederation();
  const [open, setOpen] = React.useState(false);
  const [selected, setSelected] = React.useState<string[]>([]);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [conflicts, setConflicts] = React.useState<readonly string[]>([]);
  const [noticeText, setNoticeText] = React.useState<string | null>(null);
  if (!federation.isFederated) return null;
  const peerMachines = federation.machines.filter((machine) => !machine.isSelf);
  const targets = selected.length > 0 ? selected : peerMachines.map((m) => m.machineId);

  const distribute = async (mode: 'create_only' | 'overwrite_confirmed'): Promise<void> => {
    const effectiveTargets =
      mode === 'overwrite_confirmed' && conflicts.length > 0 ? conflicts : targets;
    if (effectiveTargets.length === 0) {
      setError('请选择目标机器');
      return;
    }
    setBusy(true);
    setError(null);
    setNoticeText(null);
    try {
      const response = await apiRequest<FederationDistributeResponse>(
        'POST',
        '/api/federation/catalog/distribute',
        { kind: props.kind, ids: [props.id], targetMachineIds: effectiveTargets, mode }
      );
      const allItems = response.results.flatMap((target) =>
        target.items.map((item) => ({ ...item, machineId: target.machineId, label: target.machineLabel }))
      );
      const conflictTargets = [
        ...new Set(
          allItems
            .filter((item) => item.status === 'conflict' && item.kind === props.kind && item.id === props.id)
            .map((item) => item.machineId)
        )
      ];
      const failed = allItems.filter(
        (item) =>
          item.status === 'conflict' ||
          item.status === 'unreachable' ||
          item.status === 'missing_source'
      );
      if (conflictTargets.length > 0) {
        setConflicts(conflictTargets);
        setError('目标机器已有被修改过的版本，请选择保留对方或确认覆盖。');
      } else if (failed.length > 0) {
        setError(failed.map((item) => `${item.label}: ${item.status}`).join(' · '));
      } else {
        setConflicts([]);
        const created = allItems.filter((item) => item.status === 'created').length;
        const updated = allItems.filter((item) => item.status === 'updated').length;
        setNoticeText(
          created + updated === 0
            ? '目标机器已拥有相同版本'
            : `已分发：新增 ${created} 项，更新 ${updated} 项`
        );
        federation.refresh();
        props.onDistributed?.();
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <span className="asset-distribute-wrap">
      <button
        type="button"
        className="btn subtle sm"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          setOpen((previous) => !previous);
          setError(null);
          setConflicts([]);
          setNoticeText(null);
        }}
      >
        <Share2 size={12} aria-hidden="true" />
        分发 ▾
      </button>
      {open ? (
        <div className="asset-distribute-popover card" role="dialog" aria-label="分发到其他机器">
          <div className="row between">
            <strong>分发 {props.label ?? props.id}</strong>
            <button type="button" className="btn ghost sm" onClick={() => setOpen(false)}>
              关闭
            </button>
          </div>
          <div className="small muted">选择目标机器（默认全部对等机器）</div>
          <div className="row wrap">
            {peerMachines.map((machine) => {
              const checked = selected.includes(machine.machineId);
              return (
                <button
                  key={machine.machineId}
                  type="button"
                  className={`chip chip-button ${checked ? 'active' : ''}`}
                  aria-pressed={checked}
                  onClick={() =>
                    setSelected((previous) =>
                      previous.includes(machine.machineId)
                        ? previous.filter((id) => id !== machine.machineId)
                        : [...previous, machine.machineId]
                    )
                  }
                >
                  {machine.alias || machine.label}
                  {machine.online ? '' : ' · 离线'}
                </button>
              );
            })}
          </div>
          {error ? (
            <div className="compat-banner warn" role="alert">
              {error}
            </div>
          ) : null}
          {conflicts.length > 0 ? (
            <div className="row wrap">
              <button
                type="button"
                className="btn ghost sm"
                onClick={() => {
                  setConflicts([]);
                  setError(null);
                }}
              >
                保留对方
              </button>
              <button
                type="button"
                className="btn danger sm"
                disabled={busy}
                onClick={() => void distribute('overwrite_confirmed')}
              >
                确认覆盖
              </button>
            </div>
          ) : (
            <div className="row wrap">
              <button
                type="button"
                className="btn primary sm"
                disabled={busy || peerMachines.length === 0}
                onClick={() => void distribute('create_only')}
              >
                {busy ? '分发中…' : '确认分发（仅缺失）'}
              </button>
            </div>
          )}
          {noticeText ? <div className="small muted">{noticeText}</div> : null}
        </div>
      ) : null}
    </span>
  );
}
