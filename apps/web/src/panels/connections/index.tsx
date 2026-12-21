import * as React from 'react';
import { apiFetch, apiRequest, errorMessage } from '../../shared/api';
import type {
  AgentProfile,
  AuthMode,
  McpListResponse,
  McpProbeResult,
  McpQuickTemplate,
  McpServerRecord,
  McpTemplatesResponse,
  RolesResponse,
  SecretKeysResponse
} from '../../shared/types';
import { askConfirm, notice } from '../../shared/ui';
import { MachineScopeSwitch } from '../../shared/federation/MachineScopeSwitch';
import { useFederation } from '../../shared/federation/FederationContext';
import { ConnectionsShelf, type ConnectionsTab } from './ConnectionsShelf';
import { McpDetail } from './McpDetail';
import { McpDiscoverModal } from './McpDiscoverModal';
import { MemoryPanel } from './MemoryPanel';
import {
  draftFromDiscovered,
  draftFromServer,
  draftToRecord,
  emptyDraft,
  normalizeTemplates,
  templateToDraft,
  type McpDraft
} from './mcpTemplates';
import { SecretsDetail } from './SecretsDetail';

export interface ConnectionsPanelProps {
  readonly authMode: AuthMode;
}

export function ConnectionsPanel(props: ConnectionsPanelProps): React.ReactElement {
  const federation = useFederation();
  const [scopeMachineId, setScopeMachineId] = React.useState<string | null>(null);
  const activeScopeGeneration = React.useRef(0);
  const selfMachineId = federation.status?.selfMachineId ?? null;
  const remoteMachineId =
    scopeMachineId && selfMachineId && scopeMachineId !== selfMachineId
      ? scopeMachineId
      : null;
  const scopePath = React.useCallback(
    (path: string): string =>
      remoteMachineId ? `/api/m/${encodeURIComponent(remoteMachineId)}${path}` : path,
    [remoteMachineId]
  );
  const [tab, setTab] = React.useState<ConnectionsTab>('mcps');
  const [mcps, setMcps] = React.useState<McpServerRecord[]>([]);
  const [secretKeys, setSecretKeys] = React.useState<string[]>([]);
  const [templates, setTemplates] = React.useState<readonly McpQuickTemplate[]>(() =>
    normalizeTemplates(undefined)
  );
  const [profiles, setProfiles] = React.useState<readonly AgentProfile[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [selectedName, setSelectedName] = React.useState<string | null>(null);
  const [isNew, setIsNew] = React.useState(false);
  const [draft, setDraft] = React.useState<McpDraft>(() => emptyDraft());
  const [saving, setSaving] = React.useState(false);
  const [probe, setProbe] = React.useState<McpProbeResult | null>(null);
  const [probeBusy, setProbeBusy] = React.useState(false);
  const [mobileDetailOpen, setMobileDetailOpen] = React.useState(false);
  const [discoverOpen, setDiscoverOpen] = React.useState(false);
  const [newSecretKey, setNewSecretKey] = React.useState('');
  const [newSecretValue, setNewSecretValue] = React.useState('');
  const [secretBusy, setSecretBusy] = React.useState(false);
  const [mcpQuery, setMcpQuery] = React.useState('');
  const [selectedProfileIds, setSelectedProfileIds] = React.useState<string[]>([]);

  const loadAll = React.useCallback(async (): Promise<void> => {
    const generation = activeScopeGeneration.current;
    setLoading(true);
    try {
      const [mcpsResult, keysResult, templatesResult, rolesResult] = await Promise.allSettled([
        apiFetch<McpListResponse>(scopePath('/api/connections/mcps')),
        apiFetch<SecretKeysResponse>(scopePath('/api/connections/secrets')),
        apiFetch<McpTemplatesResponse>(scopePath('/api/connections/mcp-templates')),
        apiFetch<RolesResponse>(scopePath('/api/roles'))
      ]);
      if (generation !== activeScopeGeneration.current) return;
      if (mcpsResult.status === 'fulfilled' && Array.isArray(mcpsResult.value?.mcps)) {
        setMcps(mcpsResult.value.mcps);
      } else if (mcpsResult.status === 'rejected') {
        notice(errorMessage(mcpsResult.reason), 'bad');
      }
      if (keysResult.status === 'fulfilled' && Array.isArray(keysResult.value?.keys)) {
        setSecretKeys(keysResult.value.keys);
      }
      if (templatesResult.status === 'fulfilled') {
        setTemplates(normalizeTemplates(templatesResult.value?.templates));
      }
      if (rolesResult.status === 'fulfilled' && Array.isArray(rolesResult.value?.roles)) {
        setProfiles(rolesResult.value.roles);
      }
    } finally {
      if (generation === activeScopeGeneration.current) setLoading(false);
    }
  }, [scopePath]);

  React.useEffect(() => {
    setSelectedName(null);
    setIsNew(false);
    setMcps([]);
    setSecretKeys([]);
    setProbe(null);
    void loadAll();
  }, [loadAll, remoteMachineId]);

  const filteredMcps = React.useMemo(() => {
    const keyword = mcpQuery.trim().toLowerCase();
    if (!keyword) return mcps;
    return mcps.filter(
      (server) =>
        server.name.toLowerCase().includes(keyword) ||
        (server.description ?? '').toLowerCase().includes(keyword)
    );
  }, [mcps, mcpQuery]);

  const selectServer = (server: McpServerRecord): void => {
    setSelectedName(server.name);
    setIsNew(false);
    setDraft(draftFromServer(server));
    setProbe(null);
    setSelectedProfileIds([]);
    setMobileDetailOpen(true);
  };

  const startNew = (): void => {
    setSelectedName(null);
    setIsNew(true);
    setDraft(emptyDraft());
    setProbe(null);
    setSelectedProfileIds([]);
    setMobileDetailOpen(true);
  };

  const refreshSecrets = async (): Promise<void> => {
    const keysRes = await apiFetch<SecretKeysResponse>(scopePath('/api/connections/secrets'));
    if (Array.isArray(keysRes?.keys)) setSecretKeys(keysRes.keys);
  };

  const toggleProfile = (profileId: string): void => {
    setSelectedProfileIds((previous) =>
      previous.includes(profileId)
        ? previous.filter((entry) => entry !== profileId)
        : [...previous, profileId]
    );
  };

  const saveMcp = async (): Promise<void> => {
    if (draft.name.trim().length === 0) {
      notice('请填写 MCP 名称', 'warn');
      return;
    }
    for (const row of [...draft.envRows, ...draft.headerRows]) {
      if (row.key.trim().length > 0 && row.mode === 'secret' && row.secretKey.trim().length === 0) {
        notice('密钥引用行必须填写 secretKey', 'warn');
        return;
      }
    }
    if (draft.transport === 'stdio' && draft.command.trim().length === 0) {
      notice('stdio MCP 必须填写 command', 'warn');
      return;
    }
    if (draft.transport === 'http' && draft.url.trim().length === 0) {
      notice('http MCP 必须填写 url', 'warn');
      return;
    }
    setSaving(true);
    try {
      const record = draftToRecord(draft);
      const payload = {
        ...record,
        ...(selectedProfileIds.length > 0
          ? { assignToProfileIds: selectedProfileIds }
          : {})
      };
      const response = isNew
        ? await apiRequest<{ readonly server: McpServerRecord }>(
            'POST',
            scopePath('/api/connections/mcps'),
            payload
          )
        : await apiRequest<{ readonly server: McpServerRecord }>(
            'PUT',
            scopePath(`/api/connections/mcps/${encodeURIComponent(selectedName ?? record.name)}`),
            payload
          );
      setMcps((previous) => {
        const exists = previous.some((server) => server.name === response.server.name);
        return exists
          ? previous.map((server) =>
              server.name === response.server.name ? response.server : server
            )
          : [...previous, response.server].sort((a, b) => a.name.localeCompare(b.name));
      });
      setSelectedName(response.server.name);
      setIsNew(false);
      setDraft(draftFromServer(response.server));
      setProbe(null);
      setSelectedProfileIds([]);
      notice('MCP 服务定义已保存', 'ok');
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setSaving(false);
    }
  };

  const deleteMcp = async (): Promise<void> => {
    if (isNew || !selectedName) return;
    const confirmed = await askConfirm({
      title: '删除 MCP 服务',
      message: `确定删除 MCP 服务「${selectedName}」吗？`,
      confirmLabel: '删除',
      danger: true
    });
    if (!confirmed) return;
    try {
      await apiRequest('DELETE', scopePath(`/api/connections/mcps/${encodeURIComponent(selectedName)}`));
      const remaining = mcps.filter((server) => server.name !== selectedName);
      setMcps(remaining);
      setSelectedName(null);
      setIsNew(false);
      setDraft(emptyDraft());
      setProbe(null);
      notice('MCP 服务已删除', 'ok');
    } catch (error) {
      notice(errorMessage(error), 'bad');
    }
  };

  const runProbe = async (): Promise<void> => {
    setProbeBusy(true);
    try {
      const targetPayload =
        isNew || !selectedName
          ? { server: draftToRecord(draft), timeoutMs: 8000 }
          : { name: selectedName, timeoutMs: 8000 };
      const result = await apiRequest<McpProbeResult>(
        'POST',
        scopePath('/api/connections/mcps/probe'),
        targetPayload
      );
      setProbe(result);
      notice(
        result.ok ? 'MCP 握手成功' : `MCP 探针失败：${result.error ?? '未知错误'}`,
        result.ok ? 'ok' : 'warn'
      );
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setProbeBusy(false);
    }
  };

  const applyDiscovered = (entry: Parameters<typeof draftFromDiscovered>[0]): void => {
    setDraft(draftFromDiscovered(entry));
    setIsNew(true);
    setSelectedName(null);
    setProbe(null);
    setDiscoverOpen(false);
    setSelectedProfileIds([]);
    setMobileDetailOpen(true);
    notice(`已填入发现配置「${entry.name}」，可继续编辑后保存`, 'info');
  };

  const pickTemplate = (template: McpQuickTemplate): void => {
    setDraft(templateToDraft(template));
    setSelectedName(null);
    setIsNew(true);
    setProbe(null);
    setSelectedProfileIds([]);
    setMobileDetailOpen(true);
    notice(`已套用 MCP 模板「${template.title ?? template.name}」`, 'info');
  };

  const saveSecret = async (): Promise<void> => {
    const key = newSecretKey.trim();
    if (key.length === 0) {
      notice('请填写密钥名称', 'warn');
      return;
    }
    if (newSecretValue.length === 0) {
      notice('请填写要写入的密钥值', 'warn');
      return;
    }
    setSecretBusy(true);
    try {
      await apiRequest('PUT', scopePath(`/api/connections/secrets/${encodeURIComponent(key)}`), {
        value: newSecretValue
      });
      setNewSecretValue('');
      await refreshSecrets();
      notice(`密钥「${key}」已写入 AES-256-GCM 保险箱`, 'ok');
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setSecretBusy(false);
    }
  };

  const deleteSecret = async (key: string): Promise<void> => {
    const confirmed = await askConfirm({
      title: '删除密钥',
      message: `确定从凭据保险箱删除「${key}」吗？引用它的 MCP 服务将无法再解析该密钥。`,
      confirmLabel: '删除密钥',
      danger: true
    });
    if (!confirmed) return;
    try {
      await apiRequest('DELETE', scopePath(`/api/connections/secrets/${encodeURIComponent(key)}`));
      await refreshSecrets();
      notice(`密钥「${key}」已删除`, 'ok');
    } catch (error) {
      notice(errorMessage(error), 'bad');
    }
  };

  if (tab === 'memories') {
    return (
      <MemoryPanel
        tab={tab}
        onTabChange={setTab}
        machineScope={
          <MachineScopeSwitch
            value={scopeMachineId}
            onChange={(next) => {
              activeScopeGeneration.current += 1;
              setScopeMachineId(next);
            }}
          />
        }
      />
    );
  }

  const listTab = tab === 'secrets' ? 'secrets' : 'mcps';
  return (
    <>
      <div className={`panel-split ${mobileDetailOpen ? 'mobile-detail-open' : ''}`}>
        <ConnectionsShelf
          machineScope={
            <MachineScopeSwitch
              value={scopeMachineId}
              onChange={(next) => {
                activeScopeGeneration.current += 1;
                setScopeMachineId(next);
              }}
            />
          }
          tab={listTab}
          onTabChange={(next) => {
            setTab(next);
            setMobileDetailOpen(false);
          }}
          mcps={mcps}
          filteredMcps={filteredMcps}
          secretKeys={secretKeys}
          loading={loading}
          mcpQuery={mcpQuery}
          onMcpQueryChange={setMcpQuery}
          selectedName={selectedName}
          isNew={isNew}
          onSelect={selectServer}
          onNew={startNew}
          onOpenDiscovery={() => setDiscoverOpen(true)}
          onComposeSecret={() => setMobileDetailOpen(true)}
          onSelectSecret={(key) => {
            setNewSecretKey(key);
            setMobileDetailOpen(true);
          }}
        />
        <section className="panel-detail">
          {listTab === 'mcps' ? (
            <McpDetail
              draft={draft}
              isNew={isNew}
              selectedName={selectedName}
              authMode={props.authMode}
              templates={templates}
              secretKeys={secretKeys}
              profiles={profiles}
              selectedProfileIds={selectedProfileIds}
              saving={saving}
              probeBusy={probeBusy}
              probe={probe}
              onDraftChange={setDraft}
              onToggleProfile={toggleProfile}
              onPickTemplate={pickTemplate}
              onDelete={() => void deleteMcp()}
              onProbe={() => void runProbe()}
              onSave={() => void saveMcp()}
              onMobileBack={() => setMobileDetailOpen(false)}
            />
          ) : (
            <SecretsDetail
              secretKeys={secretKeys}
              newSecretKey={newSecretKey}
              newSecretValue={newSecretValue}
              secretBusy={secretBusy}
              onNewSecretKeyChange={setNewSecretKey}
              onNewSecretValueChange={setNewSecretValue}
              onSaveSecret={() => void saveSecret()}
              onDeleteSecret={(key) => void deleteSecret(key)}
              onMobileBack={() => setMobileDetailOpen(false)}
            />
          )}
        </section>
      </div>
      <McpDiscoverModal
        open={discoverOpen}
        onClose={() => setDiscoverOpen(false)}
        onApply={applyDiscovered}
      />
    </>
  );
}

export default ConnectionsPanel;
