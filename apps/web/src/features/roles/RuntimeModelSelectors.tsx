import { useEffect, useMemo, useState } from 'react';
import { Check, ChevronDown, ChevronUp, Search } from 'lucide-react';

import type {
  RuntimeBrandInfo,
  RuntimeDiscoveryResult,
  RuntimeInstallation,
  RuntimeNativeModel
} from '../chat/types.js';
import { StudioSelect } from '../../shared/ui/StudioSelect.js';
import { RuntimeBrandIcon } from '../runtimes/RuntimeBrandIcon.js';
import {
  classifyInstallationOrigin,
  formatRuntimeVersion,
  groupRuntimesByKind,
  runtimeDisplayName
} from '../runtimes/runtimeCatalog.js';

export interface RuntimeInstallationOption {
  readonly key: string;
  readonly kind: string;
  readonly path: string;
  readonly versionShort: string;
  readonly originLabel: string;
  readonly versionLabel: string;
  readonly isPreferred: boolean;
  readonly registered: boolean;
  readonly runtimeId?: string;
  readonly version?: string;
  readonly brand?: RuntimeBrandInfo;
}

export interface RuntimeBrandOptionGroup {
  readonly kind: string;
  readonly displayName: string;
  readonly brand?: RuntimeBrandInfo;
  readonly preferred: RuntimeInstallationOption;
  readonly installations: readonly RuntimeInstallationOption[];
}

export function runtimeChoiceKey(kind: string, executablePath: string): string {
  return `path:${kind}:${executablePath}`;
}

export function buildRuntimeBrandGroups(
  runtimes: readonly RuntimeInstallation[],
  runtimePreferences: Readonly<Record<string, string>>,
  discovery?: RuntimeDiscoveryResult | null
): {
  readonly brandGroups: readonly RuntimeBrandOptionGroup[];
  readonly allOptions: readonly RuntimeInstallationOption[];
} {
  const grouped = groupRuntimesByKind(runtimes, runtimePreferences);
  const byKind = new Map<
    string,
    {
      displayName: string;
      brand?: RuntimeBrandInfo;
      preferredKey: string;
      installations: RuntimeInstallationOption[];
      seenKeys: Set<string>;
    }
  >();

  for (const group of grouped) {
    const seenKeys = new Set<string>();
    const options: RuntimeInstallationOption[] = [];
    for (const inst of group.installations) {
      const key = runtimeChoiceKey(inst.kind, inst.executablePath);
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      const originLabel = classifyInstallationOrigin(inst.executablePath).label;
      const versionShort = formatRuntimeVersion(inst.version);
      const isPreferred = inst.runtimeId === group.preferred.runtimeId;
      options.push({
        key,
        kind: inst.kind,
        path: inst.executablePath,
        versionShort,
        originLabel,
        versionLabel: `${versionShort} · ${originLabel}${isPreferred ? ' · 首选' : ''}`,
        isPreferred,
        registered: true,
        runtimeId: inst.runtimeId,
        version: inst.version,
        ...(inst.brand === undefined ? {} : { brand: inst.brand })
      });
    }
    byKind.set(group.kind, {
      displayName: group.displayName,
      ...(group.brand === undefined ? {} : { brand: group.brand }),
      preferredKey: runtimeChoiceKey(group.preferred.kind, group.preferred.executablePath),
      installations: options,
      seenKeys
    });
  }

  for (const candidate of discovery?.candidates ?? []) {
    if (candidate.adapter.status !== 'available') continue;
    if (candidate.linkedRuntimeId !== undefined) continue;
    const key = runtimeChoiceKey(candidate.kind, candidate.executablePath);
    const existing = byKind.get(candidate.kind);
    if (existing?.seenKeys.has(key)) continue;
    const displayName = existing?.displayName ?? runtimeDisplayName(candidate.kind, candidate.brand);
    const originLabel = classifyInstallationOrigin(candidate.executablePath).label;
    const versionShort = candidate.version ? formatRuntimeVersion(candidate.version) : '待检版本';
    const isFirstForKind = existing === undefined;
    const item: RuntimeInstallationOption = {
      key,
      kind: candidate.kind,
      path: candidate.executablePath,
      versionShort,
      originLabel,
      versionLabel: `${candidate.version ? `${versionShort} · ` : ''}${originLabel}（未登记，点选自动登记）`,
      isPreferred: isFirstForKind,
      registered: false,
      ...(candidate.version ? { version: candidate.version } : {}),
      ...(candidate.brand === undefined ? {} : { brand: candidate.brand })
    };
    if (existing) {
      existing.seenKeys.add(key);
      existing.installations.push(item);
      if (existing.brand === undefined && candidate.brand !== undefined) {
        existing.brand = candidate.brand;
      }
    } else {
      byKind.set(candidate.kind, {
        displayName,
        ...(candidate.brand === undefined ? {} : { brand: candidate.brand }),
        preferredKey: key,
        installations: [item],
        seenKeys: new Set([key])
      });
    }
  }

  const brandGroups: RuntimeBrandOptionGroup[] = [];
  const allOptions: RuntimeInstallationOption[] = [];
  for (const [kind, entry] of byKind.entries()) {
    const preferred =
      entry.installations.find((item) => item.key === entry.preferredKey) ?? entry.installations[0]!;
    brandGroups.push({
      kind,
      displayName: entry.displayName,
      ...(entry.brand === undefined ? {} : { brand: entry.brand }),
      preferred,
      installations: entry.installations
    });
    allOptions.push(...entry.installations);
  }
  return { brandGroups, allOptions };
}

const EFFORT_LABELS: Readonly<Record<string, string>> = {
  off: '关闭',
  none: '无',
  minimal: '极简',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
  max: '极限',
  ultra: '极致'
};

export function effortDisplayParts(effort: string): {
  readonly label: string;
  readonly code: string;
} {
  const normalized = effort.trim().toLowerCase();
  const known = EFFORT_LABELS[normalized];
  if (known !== undefined) {
    return { label: known, code: effort };
  }
  return { label: effort, code: '' };
}

export function formatEffortLabel(effort: string | undefined): string {
  if (effort === undefined || effort.trim() === '') return '默认';
  const parts = effortDisplayParts(effort);
  return parts.code ? `${parts.label} (${parts.code})` : parts.label;
}

export function pickDefaultRuntimeModel(
  models: readonly RuntimeNativeModel[],
  preferredProviderId?: string
): {
  readonly providerId: string;
  readonly model?: RuntimeNativeModel;
  readonly effort: string;
} {
  if (models.length === 0) {
    return { providerId: preferredProviderId ?? '', effort: '' };
  }
  if (preferredProviderId !== undefined && preferredProviderId !== '') {
    const inProvider = models.filter((item) => item.providerId === preferredProviderId);
    if (inProvider.length > 0) {
      const chosen = inProvider.find((item) => item.isDefault === true) ?? inProvider[0]!;
      return {
        providerId: chosen.providerId,
        model: chosen,
        effort: chosen.defaultEffort ?? chosen.efforts?.[0] ?? ''
      };
    }
  }
  const chosen = models.find((item) => item.isDefault === true) ?? models[0]!;
  return {
    providerId: chosen.providerId,
    model: chosen,
    effort: chosen.defaultEffort ?? chosen.efforts?.[0] ?? ''
  };
}

export function reconcileEffortForModel(
  currentEffort: string,
  nextModel: RuntimeNativeModel | undefined
): string {
  const efforts = nextModel?.efforts ?? [];
  if (efforts.length === 0) return '';
  if (currentEffort !== '' && efforts.includes(currentEffort)) return currentEffort;
  return nextModel?.defaultEffort ?? efforts[0] ?? '';
}

interface RuntimeBrandPickerProps {
  readonly brandGroups: readonly RuntimeBrandOptionGroup[];
  readonly selectedKey: string;
  readonly disabled?: boolean;
  readonly ariaLabel?: string;
  readonly onSelectOption: (option: RuntimeInstallationOption) => void;
}

export function RuntimeBrandPicker({
  brandGroups,
  selectedKey,
  disabled = false,
  ariaLabel = '选择 CLI 运行时品牌',
  onSelectOption
}: RuntimeBrandPickerProps) {
  const [versionsOpen, setVersionsOpen] = useState(false);

  const selectedGroup = useMemo(
    () =>
      brandGroups.find((group) =>
        group.installations.some((item) => item.key === selectedKey)
      ),
    [brandGroups, selectedKey]
  );
  const selectedOption = useMemo(
    () => selectedGroup?.installations.find((item) => item.key === selectedKey),
    [selectedGroup, selectedKey]
  );

  if (brandGroups.length === 0) return null;

  return (
    <div className="runtime-brand-picker">
      <div className="runtime-brand-grid" role="radiogroup" aria-label={ariaLabel}>
        {brandGroups.map((group) => {
          const isSelected = selectedGroup?.kind === group.kind;
          const displayOption = isSelected && selectedOption ? selectedOption : group.preferred;
          return (
            <button
              key={group.kind}
              type="button"
              role="radio"
              aria-checked={isSelected}
              className={`runtime-brand-card${isSelected ? ' is-selected' : ''}`}
              disabled={disabled}
              onClick={() => {
                if (group.kind !== selectedGroup?.kind) {
                  setVersionsOpen(false);
                }
                onSelectOption(group.preferred);
              }}
            >
              <div className="runtime-brand-card__top">
                <RuntimeBrandIcon kind={group.kind} brand={group.brand} size={22} />
                <span className="runtime-brand-card__name">{group.displayName}</span>
                {isSelected ? (
                  <span className="runtime-brand-card__check" aria-hidden="true">
                    <Check size={13} strokeWidth={2.4} />
                  </span>
                ) : null}
              </div>
              <div className="runtime-brand-card__meta">
                <span className="tabular-nums">{displayOption.versionShort}</span>
                <span aria-hidden="true">·</span>
                <span>{displayOption.originLabel}</span>
                {!displayOption.registered ? (
                  <span className="runtime-brand-card__tag">未登记</span>
                ) : group.installations.length > 1 ? (
                  <span className="runtime-brand-card__tag">
                    {group.installations.length} 个版本
                  </span>
                ) : null}
              </div>
            </button>
          );
        })}
      </div>

      {selectedGroup !== undefined && selectedGroup.installations.length > 1 ? (
        <div className="runtime-version-switcher">
          <button
            type="button"
            className="runtime-version-switcher__toggle"
            aria-expanded={versionsOpen}
            disabled={disabled}
            onClick={() => setVersionsOpen((open) => !open)}
          >
            <span>
              {versionsOpen
                ? `收起 ${selectedGroup.displayName} 版本列表`
                : `切换该品牌其它已装版本（当前：${selectedOption?.versionLabel ?? ''}，共 ${selectedGroup.installations.length} 个）`}
            </span>
            {versionsOpen ? (
              <ChevronUp size={13} aria-hidden="true" />
            ) : (
              <ChevronDown size={13} aria-hidden="true" />
            )}
          </button>
          {versionsOpen ? (
            <div className="field runtime-version-switcher__select">
              <span>{selectedGroup.displayName} 已安装版本</span>
              <StudioSelect
                ariaLabel="该品牌已安装版本"
                size="sm"
                value={selectedKey}
                disabled={disabled}
                options={selectedGroup.installations.map((item) => ({
                  value: item.key,
                  label: item.versionLabel,
                  description: item.path
                }))}
                onChange={(key) => {
                  const found = selectedGroup.installations.find(
                    (item) => item.key === key
                  );
                  if (found) onSelectOption(found);
                }}
              />
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

interface SearchableModelPickerProps {
  readonly models: readonly RuntimeNativeModel[];
  readonly providerId: string;
  readonly modelId: string;
  readonly disabled?: boolean;
  readonly loading?: boolean;
  readonly error?: string | null;
  readonly onRetry?: () => void;
  readonly onSelectProvider: (providerId: string) => void;
  readonly onSelectModel: (model: RuntimeNativeModel) => void;
  readonly emptyMessage?: string;
}

export function SearchableModelPicker({
  models,
  providerId,
  modelId,
  disabled = false,
  loading = false,
  error = null,
  onRetry,
  onSelectProvider,
  onSelectModel,
  emptyMessage = '当前 Runtime 未报告可用模型。'
}: SearchableModelPickerProps) {
  const [query, setQuery] = useState('');

  useEffect(() => {
    setQuery('');
  }, [models]);

  const providers = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of models) {
      counts.set(item.providerId, (counts.get(item.providerId) ?? 0) + 1);
    }
    return [...counts.entries()].map(([id, count]) => ({ id, count }));
  }, [models]);

  const providerModels = useMemo(() => {
    if (providerId === '') return models;
    return models.filter((item) => item.providerId === providerId);
  }, [models, providerId]);

  const normalizedQuery = query.trim().toLowerCase();
  const filteredModels = useMemo(() => {
    if (normalizedQuery === '') return providerModels;
    return providerModels.filter((item) => {
      const hay = `${item.displayName ?? ''} ${item.modelId} ${item.providerId}`.toLowerCase();
      return hay.includes(normalizedQuery);
    });
  }, [normalizedQuery, providerModels]);

  if (loading) {
    return (
      <div className="model-picker model-picker--state" role="status">
        正在读取模型目录与账号状态…
      </div>
    );
  }

  if (error) {
    return (
      <div className="model-picker model-picker--error" role="status">
        <span>{error}</span>
        {onRetry ? (
          <button type="button" className="quiet-button" onClick={onRetry}>
            重试
          </button>
        ) : null}
      </div>
    );
  }

  if (models.length === 0) {
    return (
      <div className="model-picker model-picker--state" role="status">
        {emptyMessage}
      </div>
    );
  }

  return (
    <div className="model-picker">
      {providers.length > 1 ? (
        <div className="model-picker__providers" role="radiogroup" aria-label="Provider">
          {providers.map((provider) => {
            const active = provider.id === providerId;
            return (
              <button
                key={provider.id}
                type="button"
                role="radio"
                aria-checked={active}
                className={`model-picker__provider-pill${active ? ' is-selected' : ''}`}
                disabled={disabled}
                onClick={() => {
                  setQuery('');
                  onSelectProvider(provider.id);
                }}
              >
                <span>{provider.id}</span>
                <small className="tabular-nums">{provider.count}</small>
              </button>
            );
          })}
        </div>
      ) : null}

      <div className="model-picker__search">
        <Search size={14} aria-hidden="true" />
        <input
          type="search"
          aria-label="搜索模型"
          placeholder={`搜索 ${providerId || '全部'} 模型名称或 ID…`}
          value={query}
          disabled={disabled}
          onChange={(event) => setQuery(event.target.value)}
        />
        {normalizedQuery !== '' ? (
          <span className="model-picker__count tabular-nums">
            {filteredModels.length} / {providerModels.length}
          </span>
        ) : (
          <span className="model-picker__count tabular-nums">{providerModels.length} 个模型</span>
        )}
      </div>

      {filteredModels.length === 0 ? (
        <div className="model-picker__empty" role="status">
          <span>没有模型匹配 “{query.trim()}”。</span>
          <button
            type="button"
            className="config-link"
            onClick={() => setQuery('')}
          >
            清除搜索
          </button>
        </div>
      ) : (
        <div className="model-picker__list" role="listbox" aria-label="模型列表">
          {filteredModels.map((item) => {
            const selected = item.providerId === providerId && item.modelId === modelId;
            const label = item.displayName && item.displayName.trim() !== '' ? item.displayName : item.modelId;
            return (
              <button
                key={`${item.providerId}/${item.modelId}`}
                type="button"
                role="option"
                aria-selected={selected}
                className={`model-picker__option${selected ? ' is-selected' : ''}`}
                disabled={disabled}
                onClick={() => onSelectModel(item)}
              >
                <span className="model-picker__option-main">
                  <span className="model-picker__option-title">
                    <strong>{label}</strong>
                    {item.isDefault === true ? (
                      <span className="model-picker__badge model-picker__badge--default">默认</span>
                    ) : null}
                    {item.catalogSource === 'bundled' ? (
                      <span className="model-picker__badge">离线目录</span>
                    ) : null}
                  </span>
                  <span className="model-picker__option-id">{item.modelId}</span>
                </span>
                <span className="model-picker__option-right">
                  {item.efforts && item.efforts.length > 0 ? (
                    <span className="model-picker__efforts-hint tabular-nums">
                      {item.efforts.length} 档思考
                    </span>
                  ) : null}
                  {selected ? (
                    <Check size={14} className="model-picker__check" aria-hidden="true" />
                  ) : null}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

interface ThinkingEffortPillsProps {
  readonly efforts?: readonly string[];
  readonly value: string;
  readonly defaultEffort?: string;
  readonly disabled?: boolean;
  readonly onChange: (effort: string) => void;
}

export function ThinkingEffortPills({
  efforts,
  value,
  defaultEffort,
  disabled = false,
  onChange
}: ThinkingEffortPillsProps) {
  if (efforts === undefined || efforts.length === 0) return null;

  return (
    <div className="thinking-pills" role="radiogroup" aria-label="思考强度">
      {efforts.map((effort) => {
        const selected = value === effort;
        const parts = effortDisplayParts(effort);
        const isDefault = defaultEffort === effort;
        return (
          <button
            key={effort}
            type="button"
            role="radio"
            aria-checked={selected}
            className={`thinking-pill${selected ? ' is-selected' : ''}`}
            disabled={disabled}
            onClick={() => onChange(effort)}
          >
            <span className="thinking-pill__label">{parts.label}</span>
            {parts.code ? <span className="thinking-pill__code">{parts.code}</span> : null}
            {isDefault ? <span className="thinking-pill__dot" title="模型默认档位" aria-hidden="true" /> : null}
          </button>
        );
      })}
    </div>
  );
}
