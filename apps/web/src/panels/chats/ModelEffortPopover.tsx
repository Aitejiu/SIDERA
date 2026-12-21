import * as React from 'react';
import { ChevronDown, RotateCcw } from 'lucide-react';
import { apiFetch } from '../../shared/api';
import type {
  RuntimeModelEntry,
  RuntimeModelsResponse,
  RuntimeOverviewEntry
} from '../../shared/types';
import { Pick, RuntimeBadge, type PickOption } from '../../shared/ui';

export interface ModelEffortPopoverProps {
  readonly runtimeId: string;
  readonly model: string | null;
  readonly effort: string | null;
  readonly runtimes: readonly RuntimeOverviewEntry[];
  readonly running: boolean;
  readonly hasOverride?: boolean;
  readonly onSwitchRuntime: (
    runtimeId: string,
    model?: string,
    effort?: string
  ) => Promise<void> | void;
  readonly onResetDefaults?: () => void;
}

function runtimeOptions(
  runtimes: readonly RuntimeOverviewEntry[]
): readonly PickOption<string>[] {
  const map = new Map<string, string>();
  for (const runtime of runtimes) {
    map.set(runtime.id, runtime.descriptor.brand?.name ?? runtime.id);
  }
  for (const fallback of ['claude', 'codex', 'antigravity', 'opencode', 'pi', 'dsh', 'muse']) {
    if (!map.has(fallback)) map.set(fallback, fallback);
  }
  return [...map.entries()].map(([id, name]) => ({
    value: id,
    label: `${name} (${id})`
  }));
}

export function ModelEffortPopover(props: ModelEffortPopoverProps): React.ReactElement {
  const [open, setOpen] = React.useState(false);
  const [models, setModels] = React.useState<readonly RuntimeModelEntry[]>([]);
  const [loading, setLoading] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const rootRef = React.useRef<HTMLDivElement | null>(null);
  const options = React.useMemo(() => runtimeOptions(props.runtimes), [props.runtimes]);

  React.useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    void (async () => {
      try {
        const response = await apiFetch<RuntimeModelsResponse>(
          `/api/runtimes/${encodeURIComponent(props.runtimeId)}/models`
        );
        if (!cancelled && Array.isArray(response?.models)) setModels(response.models);
        else if (!cancelled) setModels([]);
      } catch {
        if (!cancelled) setModels([]);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, props.runtimeId]);

  React.useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const selectedModel = models.find((entry) => entry.id === props.model) ?? null;
  const effortOptions = React.useMemo(() => {
    if (selectedModel?.effortDetails && selectedModel.effortDetails.length > 0) {
      return selectedModel.effortDetails.map((detail) => ({
        id: detail.id,
        label: detail.displayName ?? detail.id,
        description: detail.description
      }));
    }
    return (selectedModel?.effortLevels ?? []).map((id) => ({
      id,
      label: id,
      description: undefined
    }));
  }, [selectedModel]);

  const apply = async (
    runtimeId: string,
    model?: string,
    effort?: string
  ): Promise<void> => {
    setBusy(true);
    try {
      await props.onSwitchRuntime(runtimeId, model, effort);
      setOpen(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="model-effort-popover" ref={rootRef}>
      <button
        type="button"
        className="btn ghost sm model-effort-trigger"
        aria-label="当前运行时与模型"
        aria-expanded={open}
        aria-haspopup="dialog"
        disabled={props.running}
        title={props.running ? '运行中不可切换运行时' : '当前 CLI / 模型 · 思考强度'}
        onClick={() => setOpen((previous) => !previous)}
      >
        <RuntimeBadge runtimeId={props.runtimeId} model={props.model} />
        <span className="small muted">
          {props.effort ? `思考：${props.effort}` : '思考：默认'}
        </span>
        {props.hasOverride ? (
          <span className="override-dot" data-testid="override-dot" aria-label="本对话已覆盖默认模型" />
        ) : null}
        <ChevronDown size={12} aria-hidden="true" />
      </button>
      {open ? (
        <div className="model-effort-panel" role="dialog" aria-label="模型与思考强度选择">
          <div className="row between wrap">
            <strong>当前 CLI / 模型</strong>
            <div className="row">
              {props.hasOverride ? (
                <span className="row small muted">
                  <span className="override-dot" aria-hidden="true" />
                  本对话覆盖
                </span>
              ) : null}
              {props.onResetDefaults ? (
                <button
                  type="button"
                  className="btn ghost sm"
                  onClick={() => {
                    props.onResetDefaults?.();
                    setOpen(false);
                  }}
                >
                  <RotateCcw size={12} aria-hidden="true" />
                  恢复默认
                </button>
              ) : null}
            </div>
          </div>
          <div className="field">
            <label>运行时</label>
            <Pick
              ariaLabel="对话运行时"
              value={props.runtimeId}
              options={options}
              disabled={busy || props.running}
              onChange={(next) => {
                if (next !== props.runtimeId) void apply(next, undefined, undefined);
              }}
            />
          </div>
          <div className="field">
            <label>模型</label>
            {loading ? (
              <span className="small muted">读取模型列表…</span>
            ) : models.length === 0 ? (
              <span className="small muted">
                当前 CLI 未返回模型元数据，沿用运行时默认模型。
              </span>
            ) : (
              <div className="model-option-list" role="listbox" aria-label="模型列表">
                <button
                  type="button"
                  role="option"
                  aria-selected={!props.model}
                  className={`model-option ${!props.model ? 'active' : ''}`}
                  disabled={busy}
                  onClick={() => void apply(props.runtimeId, undefined, props.effort ?? undefined)}
                >
                  <span>使用运行时默认模型</span>
                </button>
                {models.map((entry) => (
                  <button
                    key={entry.id}
                    type="button"
                    role="option"
                    aria-selected={props.model === entry.id}
                    className={`model-option ${props.model === entry.id ? 'active' : ''}`}
                    disabled={busy}
                    onClick={() =>
                      void apply(props.runtimeId, entry.id, props.effort ?? undefined)
                    }
                  >
                    <span>{entry.label}</span>
                    <span className="small muted mono">{entry.id}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
          <div className="field">
            <label>思考强度</label>
            <div className="row wrap" role="group" aria-label="思考强度选项">
              <button
                type="button"
                className={`chip chip-button ${props.effort === null ? 'active' : ''}`}
                aria-pressed={props.effort === null}
                disabled={busy}
                onClick={() => void apply(props.runtimeId, props.model ?? undefined, undefined)}
              >
                默认（不强制指定）
              </button>
              {effortOptions.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  className={`chip chip-button ${props.effort === option.id ? 'active' : ''}`}
                  aria-pressed={props.effort === option.id}
                  title={option.description}
                  disabled={busy}
                  onClick={() =>
                    void apply(
                      props.runtimeId,
                      props.model ?? selectedModel?.id ?? undefined,
                      option.id
                    )
                  }
                >
                  {option.label}
                  {option.description ? (
                    <span className="small muted effort-desc">{option.description}</span>
                  ) : null}
                </button>
              ))}
            </div>
            {selectedModel?.effortDetails && selectedModel.effortDetails.length > 0 ? (
              <div className="effort-detail-list small muted">
                {selectedModel.effortDetails
                  .filter((detail) => detail.description)
                  .map((detail) => (
                    <div key={detail.id}>
                      <strong>{detail.displayName ?? detail.id}</strong>：{detail.description}
                    </div>
                  ))}
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}
