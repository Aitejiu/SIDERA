import * as React from 'react';
import { Check, Copy, KeyRound, Link2, Pencil, RefreshCw, Trash2, UploadCloud } from 'lucide-react';
import { apiRequest, errorMessage } from '../../shared/api';
import { useFederation, machineDisplayLabel } from '../../shared/federation/FederationContext';
import { formatBytes, formatTime } from '../../shared/format';
import type { AuthMode, PeerJoinCreateResponse } from '../../shared/types';
import { Modal, askConfirm, notice } from '../../shared/ui';

export interface PeerMachineModalProps {
  readonly open: boolean;
  readonly authMode: AuthMode;
  readonly onClose: () => void;
}

function connectionLabel(machine: {
  readonly connectionKind: string;
  readonly endpoints: readonly { readonly kind: string }[];
}): string {
  if (machine.connectionKind === 'self') return '本机';
  if (machine.connectionKind === 'tunnel') return '互联隧道';
  if (machine.connectionKind === 'snapshot') return '离线快照';
  if (machine.connectionKind === 'direct') {
    const kinds = new Set(machine.endpoints.map((endpoint) => endpoint.kind));
    if (kinds.has('overlay_ip')) return 'Tailscale 直连';
    if (kinds.has('lan') || kinds.has('loopback')) return '局域网直连';
    if (kinds.has('public')) return '公网直连';
    return '直连';
  }
  return '离线';
}

export function PeerMachineModal(props: PeerMachineModalProps): React.ReactElement {
  const federation = useFederation();
  const [joinCode, setJoinCode] = React.useState('');
  const [copied, setCopied] = React.useState(false);
  const [pasteCode, setPasteCode] = React.useState('');
  const [machineLabel, setMachineLabel] = React.useState('');
  const [sshTarget, setSshTarget] = React.useState('');
  const [remotePort, setRemotePort] = React.useState('4519');
  const [busy, setBusy] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [renamingId, setRenamingId] = React.useState<string | null>(null);
  const [renameDraft, setRenameDraft] = React.useState('');
  const [dragMachineId, setDragMachineId] = React.useState<string | null>(null);
  const isOwner = props.authMode === 'local_loopback';
  const machines = federation.status?.machines ?? [];

  React.useEffect(() => {
    if (!props.open) return;
    setError(null);
    void federation.refresh();
  }, [props.open]);

  const createCode = async (): Promise<void> => {
    setBusy('create');
    setError(null);
    try {
      const response = await apiRequest<PeerJoinCreateResponse>(
        'POST',
        '/api/peer-transfer/join/create-code',
        {}
      );
      setJoinCode(response.joinCode);
      setCopied(false);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const copyCode = async (): Promise<void> => {
    if (!joinCode) return;
    try {
      await navigator.clipboard?.writeText(joinCode);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      notice('复制失败，请手动选择口令文本复制', 'warn');
    }
  };

  const acceptCode = async (): Promise<void> => {
    if (pasteCode.trim().length === 0) {
      setError('请粘贴对方的 sidera-join:// 互联口令');
      return;
    }
    setBusy('accept');
    setError(null);
    try {
      await apiRequest<Record<string, unknown>>('POST', '/api/peer-transfer/join/accept-code', {
        joinCode: pasteCode.trim(),
        ...(machineLabel.trim().length > 0 ? { machineLabel: machineLabel.trim() } : {})
      });
      setPasteCode('');
      notice('已添加并连通另一台机器', 'ok');
      await federation.refresh();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const joinSsh = async (): Promise<void> => {
    if (sshTarget.trim().length === 0) {
      setError('请填写 SSH 主机名，如 VPS 或 user@host');
      return;
    }
    const portNumber = Number(remotePort);
    if (!Number.isInteger(portNumber) || portNumber <= 0 || portNumber > 65535) {
      setError('端口号必须在 1–65535 之间');
      return;
    }
    setBusy('ssh');
    setError(null);
    try {
      await apiRequest<Record<string, unknown>>('POST', '/api/peer-transfer/join/ssh', {
        sshTarget: sshTarget.trim(),
        remotePort: portNumber,
        ...(machineLabel.trim().length > 0 ? { machineLabel: machineLabel.trim() } : {})
      });
      setSshTarget('');
      notice('已通过 SSH 主机名完成一键互信', 'ok');
      await federation.refresh();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const saveRename = async (machineId: string): Promise<void> => {
    const label = renameDraft.trim();
    if (label.length === 0) return;
    setBusy('rename');
    setError(null);
    try {
      await apiRequest('PATCH', `/api/federation/machines/${encodeURIComponent(machineId)}`, {
        label
      });
      setRenamingId(null);
      setRenameDraft('');
      await federation.refresh();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const removeMachine = async (machineId: string, label: string): Promise<void> => {
    const confirmed = await askConfirm({
      title: '移除已连接机器',
      message: `确定移除「${label}」及其互联关系吗？最近一次离线快照也会被移除。`,
      confirmLabel: '移除机器',
      danger: true
    });
    if (!confirmed) return;
    setBusy('remove');
    setError(null);
    try {
      await apiRequest('DELETE', `/api/federation/machines/${encodeURIComponent(machineId)}`);
      await federation.refresh();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const airdropFile = async (machineId: string, file: File): Promise<void> => {
    setBusy(`drop-${machineId}`);
    setError(null);
    try {
      const response = await fetch(
        `/api/peer-transfer/uploads/machine/${encodeURIComponent(machineId)}?filename=${encodeURIComponent(
          file.name
        )}`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/x-sidera-stream',
            'x-sidera-filename': encodeURIComponent(file.name),
            'x-sidera-size': String(file.size)
          },
          body: file
        }
      );
      const text = await response.text();
      if (!response.ok) {
        let message = `空投失败 (${response.status})`;
        try {
          const parsed = JSON.parse(text) as Record<string, unknown>;
          if (typeof parsed.message === 'string') message = parsed.message;
        } catch {
          // Keep default.
        }
        throw new Error(message);
      }
      notice(`已把 ${file.name}（${formatBytes(file.size)}）发送到目标机器`, 'ok');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <Modal
      open={props.open}
      title="多机互联"
      width={760}
      onClose={props.onClose}
      footer={
        <button type="button" className="btn ghost" onClick={props.onClose}>
          完成
        </button>
      }
    >
      <div className="col peer-machine-modal">
        <section className="card soft">
          <div className="row between wrap">
            <div className="card-title">
              <Link2 size={14} aria-hidden="true" />
              添加另一台机器
            </div>
            <button
              type="button"
              className="btn subtle sm"
              disabled={federation.loading}
              onClick={() => void federation.refresh()}
            >
              <RefreshCw size={12} aria-hidden="true" />
              刷新互联状态
            </button>
          </div>
          <p className="small muted">
            不需要配置公网 IP 或端口映射：复制下方单行口令发给另一台机器，或在另一台机器粘贴即可互相连通。
          </p>
          {error ? (
            <div className="compat-banner bad" role="alert">
              {error}
            </div>
          ) : null}
          <div className="peer-join-grid">
            <div className="card">
              <div className="card-title">复制我的互联口令</div>
              <button
                type="button"
                className="btn primary sm"
                disabled={!isOwner || busy === 'create'}
                onClick={() => void createCode()}
              >
                <KeyRound size={12} aria-hidden="true" />
                {busy === 'create' ? '生成中…' : '生成一次性口令'}
              </button>
              {joinCode ? (
                <div className="col">
                  <textarea
                    className="textarea mono small"
                    aria-label="我的互联口令"
                    readOnly
                    rows={3}
                    value={joinCode}
                  />
                  <button type="button" className="btn subtle sm" onClick={() => void copyCode()}>
                    {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                    {copied ? '已复制' : '复制口令'}
                  </button>
                </div>
              ) : null}
            </div>
            <div className="card">
              <div className="card-title">粘贴对方互联口令</div>
              <textarea
                className="textarea mono small"
                aria-label="粘贴对方互联口令"
                rows={3}
                placeholder="sidera-join://…"
                value={pasteCode}
                onChange={(event) => setPasteCode(event.target.value)}
              />
              <input
                className="input"
                aria-label="本机在对方机器上的显示名称"
                placeholder="本机显示名称（可选，如 Studio Mac）"
                value={machineLabel}
                onChange={(event) => setMachineLabel(event.target.value)}
              />
              <button
                type="button"
                className="btn primary sm"
                disabled={!isOwner || busy === 'accept'}
                onClick={() => void acceptCode()}
              >
                {busy === 'accept' ? '正在竞速直连…' : '使用口令连接'}
              </button>
            </div>
          </div>
          {isOwner ? (
            <div className="card">
              <div className="card-title">通过 SSH 主机名一键连接</div>
              <div className="row wrap">
                <input
                  className="input grow"
                  aria-label="SSH 主机名"
                  placeholder="SSH 主机名，如 VPS 或 user@host"
                  value={sshTarget}
                  onChange={(event) => setSshTarget(event.target.value)}
                />
                <input
                  className="input"
                  style={{ width: 90 }}
                  aria-label="对方端口"
                  value={remotePort}
                  onChange={(event) => setRemotePort(event.target.value)}
                />
                <button
                  type="button"
                  className="btn primary sm"
                  disabled={busy === 'ssh'}
                  onClick={() => void joinSsh()}
                >
                  {busy === 'ssh' ? '正在互信…' : 'SSH 一键连接'}
                </button>
              </div>
              <span className="small muted">
                仅允许常规主机名或 user@host；以 - 开头、含空格或控制字符的目标会被立即拒绝。
              </span>
            </div>
          ) : null}
        </section>

        <section className="col">
          <div className="row between">
            <strong>已连接的机器（{machines.length}）</strong>
            <span className="small muted">可把本地文件直接拖到在线机器卡片上发送</span>
          </div>
          {machines.map((machine) => {
            const online = machine.online;
            const label = machineDisplayLabel(machine);
            return (
              <div
                key={machine.machineId}
                className={`card peer-machine-card ${dragMachineId === machine.machineId ? 'drop-target' : ''}`}
                data-testid={`peer-machine-${machine.machineId}`}
                onDragOver={(event) => {
                  if (machine.isSelf || !online) return;
                  event.preventDefault();
                  setDragMachineId(machine.machineId);
                }}
                onDragLeave={() => setDragMachineId(null)}
                onDrop={(event) => {
                  if (machine.isSelf || !online) return;
                  event.preventDefault();
                  setDragMachineId(null);
                  const file = event.dataTransfer?.files?.[0];
                  if (file) void airdropFile(machine.machineId, file);
                }}
              >
                <div className="row between wrap">
                  <div className="col">
                    {renamingId === machine.machineId ? (
                      <div className="row">
                        <input
                          className="input"
                          aria-label={`重命名机器 ${label}`}
                          value={renameDraft}
                          onChange={(event) => setRenameDraft(event.target.value)}
                        />
                        <button
                          type="button"
                          className="btn primary sm"
                          disabled={busy === 'rename'}
                          onClick={() => void saveRename(machine.machineId)}
                        >
                          保存
                        </button>
                        <button
                          type="button"
                          className="btn ghost sm"
                          onClick={() => setRenamingId(null)}
                        >
                          取消
                        </button>
                      </div>
                    ) : (
                      <strong>{label}</strong>
                    )}
                    <span className="small muted">
                      {machine.hostname} · {machine.platform} ·{' '}
                      {online ? '在线' : machine.isSnapshot ? '离线（最近快照）' : '离线'}
                      {machine.latencyMs !== null && online ? ` · ${machine.latencyMs}ms` : ''}
                      {machine.lastSeenAt ? ` · 最近 ${formatTime(machine.lastSeenAt)}` : ''}
                    </span>
                  </div>
                  <div className="row wrap">
                    <span className={`chip ${online ? 'ok' : 'warn'}`}>
                      {connectionLabel(machine)}
                    </span>
                    <button
                      type="button"
                      className="btn ghost sm"
                      disabled={busy === 'rename'}
                      onClick={() => {
                        setRenamingId(machine.machineId);
                        setRenameDraft(machine.alias || machine.label);
                      }}
                    >
                      <Pencil size={11} aria-hidden="true" />
                      重命名
                    </button>
                    {!machine.isSelf ? (
                      <button
                        type="button"
                        className="btn ghost sm"
                        disabled={busy === 'remove'}
                        onClick={() => void removeMachine(machine.machineId, label)}
                      >
                        <Trash2 size={11} aria-hidden="true" />
                        断开移除
                      </button>
                    ) : null}
                  </div>
                </div>
                {!machine.isSelf ? (
                  <label className="row small muted peer-airdrop-label">
                    <UploadCloud size={12} aria-hidden="true" />
                    拖放文件到这里，或点击选择文件空投
                    <input
                      type="file"
                      aria-label={`空投文件到 ${label}`}
                      disabled={!online || busy === `drop-${machine.machineId}`}
                      onChange={(event) => {
                        const file = event.target.files?.[0];
                        if (file) void airdropFile(machine.machineId, file);
                        event.target.value = '';
                      }}
                    />
                  </label>
                ) : null}
              </div>
            );
          })}
        </section>
      </div>
    </Modal>
  );
}
