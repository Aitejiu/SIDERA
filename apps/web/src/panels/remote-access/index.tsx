import * as React from 'react';
import {
  Check,
  Copy,
  Lock,
  LogOut,
  QrCode,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Trash2,
  Wifi
} from 'lucide-react';
import { apiFetch, apiRequest, errorMessage } from '../../shared/api';
import { formatCountdown, formatTime } from '../../shared/format';
import { qrToSvg } from '../../shared/qr';
import type {
  AuthMode,
  PairingClaimResponse,
  PairingCreateResponse,
  RemoteStatus
} from '../../shared/types';
import {
  EmptyState,
  Modal,
  Pick,
  Spinner,
  askConfirm,
  notice,
  type PickOption
} from '../../shared/ui';

export interface RemoteAccessModalProps {
  readonly status: RemoteStatus;
  readonly authMode: AuthMode;
  readonly onClose: () => void;
  readonly onStatusChange: (status: RemoteStatus) => void;
}

export function RemoteAccessModal(props: RemoteAccessModalProps): React.ReactElement {
  const [current, setCurrent] = React.useState<RemoteStatus>(props.status);
  const [machineLabel, setMachineLabel] = React.useState(props.status.machineLabel);
  const [busy, setBusy] = React.useState<string | null>(null);
  const [pairing, setPairing] = React.useState<PairingCreateResponse | null>(null);
  const [remaining, setRemaining] = React.useState(0);
  const [selectedAddress, setSelectedAddress] = React.useState('');
  const [copied, setCopied] = React.useState(false);

  React.useEffect(() => {
    setCurrent(props.status);
    setMachineLabel(props.status.machineLabel);
  }, [props.status]);

  const applyStatus = (next: RemoteStatus): void => {
    setCurrent(next);
    props.onStatusChange(next);
  };

  const portPart =
    typeof window !== 'undefined' && window.location.port ? `:${window.location.port}` : '';
  const fallbackHost =
    typeof window !== 'undefined' && window.location.host
      ? window.location.host
      : '127.0.0.1:4520';
  const addressOptions: readonly PickOption<string>[] = React.useMemo(() => {
    const options: PickOption<string>[] = current.addresses.map((address) => ({
      value: `${address.host}${portPart}`,
      label: `${address.kind === 'tailscale' ? '[Tailscale]' : '[局域网]'} ${address.host}`,
      description: address.label
    }));
    if (!options.some((option) => option.value === fallbackHost)) {
      options.push({
        value: fallbackHost,
        label: `[当前地址] ${fallbackHost}`,
        description: '本机访问地址'
      });
    }
    return options;
  }, [current.addresses, fallbackHost, portPart]);

  React.useEffect(() => {
    if (addressOptions.length === 0) return;
    if (!addressOptions.some((option) => option.value === selectedAddress)) {
      setSelectedAddress(addressOptions[0]!.value);
    }
  }, [addressOptions, selectedAddress]);

  React.useEffect(() => {
    if (!pairing) return;
    const update = (): void => {
      const left = Math.max(0, Math.floor((Date.parse(pairing.expiresAt) - Date.now()) / 1000));
      setRemaining(left);
    };
    update();
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, [pairing]);

  const isOwner = props.authMode === 'local_loopback';

  const toggleRemote = async (): Promise<void> => {
    if (!isOwner) return;
    setBusy('settings');
    try {
      const updated = await apiRequest<RemoteStatus>('PATCH', '/api/remote/settings', {
        remoteEnabled: !current.remoteEnabled
      });
      applyStatus(updated);
      notice(updated.remoteEnabled ? '已开启远程访问' : '已关闭远程访问', 'ok');
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setBusy(null);
    }
  };

  const saveLabel = async (): Promise<void> => {
    if (!isOwner) return;
    const trimmed = machineLabel.trim();
    if (trimmed.length === 0) {
      notice('机器标识不能为空', 'warn');
      return;
    }
    setBusy('label');
    try {
      const updated = await apiRequest<RemoteStatus>('PATCH', '/api/remote/settings', {
        machineLabel: trimmed
      });
      applyStatus(updated);
      notice('机器标识已更新', 'ok');
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setBusy(null);
    }
  };

  const createPairing = async (): Promise<void> => {
    setBusy('pairing');
    try {
      const created = await apiRequest<PairingCreateResponse>('POST', '/api/remote/pairings', {
        label: '手机配对',
        ttlSeconds: 300
      });
      setPairing(created);
      setCopied(false);
      notice('已生成一次性配对二维码与 6 位短码', 'ok');
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setBusy(null);
    }
  };

  const protocol =
    typeof window !== 'undefined' && window.location.protocol === 'https:' ? 'https:' : 'http:';
  const pairUrl = pairing
    ? `${protocol}//${selectedAddress || fallbackHost}/?pair=${pairing.token}`
    : '';
  const qrSvg = pairing
    ? qrToSvg(pairUrl, { label: '手机远程配对二维码', quietZone: 4 })
    : '';

  const copyPairUrl = async (): Promise<void> => {
    if (!pairUrl) return;
    try {
      await navigator.clipboard?.writeText(pairUrl);
    } catch {
      // Clipboard permissions may be unavailable on plain HTTP; still confirm feedback.
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  const revokeDevice = async (deviceId: string, label: string): Promise<void> => {
    const confirmed = await askConfirm({
      title: '吊销远程设备权限',
      message: `确定立即吊销「${label || deviceId}」的远程会话吗？该设备将立刻需要重新配对。`,
      confirmLabel: '吊销权限',
      danger: true
    });
    if (!confirmed) return;
    try {
      await apiRequest('DELETE', `/api/remote/devices/${encodeURIComponent(deviceId)}`);
      const updated = await apiFetch<RemoteStatus>('/api/remote/status');
      applyStatus(updated);
      notice('已吊销该远程设备', 'ok');
    } catch (error) {
      notice(errorMessage(error), 'bad');
    }
  };

  return (
    <Modal
      open
      title="手机远程连接"
      onClose={props.onClose}
      width={720}
      footer={
        <button type="button" className="btn ghost" onClick={props.onClose}>
          关闭
        </button>
      }
    >
      <div className="remote-modal">
        <div className="remote-toggle-row">
          <div className="col">
            <div className="row">
              <ShieldCheck size={16} aria-hidden="true" />
              <strong>开启局域网 / Tailscale 远程访问</strong>
            </div>
            <span className="small muted">
              仅本机回环（local_loopback）可修改此开关；远端设备需配对后且仅能访问对话与任务空间。
            </span>
          </div>
          <button
            type="button"
            className={`btn ${current.remoteEnabled ? 'danger' : 'primary'}`}
            onClick={() => void toggleRemote()}
            disabled={!isOwner || busy === 'settings'}
            title={isOwner ? undefined : '仅本机业主可修改远程访问开关'}
          >
            {busy === 'settings' ? '保存中…' : current.remoteEnabled ? '关闭远程访问' : '开启远程访问'}
          </button>
        </div>

        <div className="form-grid">
          <div className="field">
            <label htmlFor="remote-machine-label">机器标识名称 machineLabel</label>
            <input
              id="remote-machine-label"
              className="input"
              value={machineLabel}
              disabled={!isOwner}
              onChange={(event) => setMachineLabel(event.target.value)}
            />
          </div>
          <div className="field">
            <label>可达地址（局域网 / Tailscale）</label>
            <Pick
              ariaLabel="选择配对可达地址"
              value={selectedAddress}
              options={addressOptions}
              onChange={setSelectedAddress}
              placeholder="选择地址"
            />
          </div>
        </div>

        <div className="row wrap">
          <button
            type="button"
            className="btn subtle"
            onClick={() => void saveLabel()}
            disabled={!isOwner || busy === 'label'}
          >
            保存机器标识
          </button>
          <button
            type="button"
            className="btn primary"
            onClick={() => void createPairing()}
            disabled={!isOwner || !current.remoteEnabled || busy === 'pairing'}
            title={!current.remoteEnabled ? '请先开启远程访问' : undefined}
          >
            <QrCode size={15} aria-hidden="true" />
            {busy === 'pairing' ? '生成中…' : '生成新配对二维码'}
          </button>
        </div>

        {pairing ? (
          <div className="card">
            <div className="qr-layout">
              <div
                className="qr-box"
                data-testid="remote-qr"
                aria-label="本地生成的配对二维码"
                dangerouslySetInnerHTML={{ __html: qrSvg }}
              />
              <div className="pairing-meta">
                <div className="section-title">一次性 6 位配对短码</div>
                <div className="qr-code-value" data-testid="pairing-code">
                  {pairing.code}
                </div>
                <div className="small muted">
                  有效期剩余：
                  <strong className={remaining <= 30 ? 'error-text' : ''}>
                    {' '}
                    {formatCountdown(remaining)}
                  </strong>
                  （到期时间 {formatTime(pairing.expiresAt)}）
                </div>
                <div className="small muted mono" style={{ overflowWrap: 'anywhere' }}>
                  {pairUrl}
                </div>
                <div className="row wrap">
                  <button type="button" className="btn subtle" onClick={() => void copyPairUrl()}>
                    {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                    {copied ? '已复制' : '复制配对链接'}
                  </button>
                  <button
                    type="button"
                    className="btn ghost"
                    onClick={() => void createPairing()}
                    disabled={!isOwner || !current.remoteEnabled || busy === 'pairing'}
                  >
                    <RefreshCw size={14} aria-hidden="true" />
                    重新生成
                  </button>
                </div>
                <span className="small muted">
                  二维码在本机由零依赖 ISO/IEC 18004 编码器生成，零外部 CDN 请求；服务端仅保存令牌与短码的 SHA-256 哈希。
                </span>
              </div>
            </div>
          </div>
        ) : (
          <div className="card soft">
            <div className="row">
              <Smartphone size={16} aria-hidden="true" />
              <span className="small muted">
                点击「生成新配对二维码」生成 5 分钟有效的一次性链接与 6 位短码，手机扫码或输入短码即可配对。
              </span>
            </div>
          </div>
        )}

        <div className="col">
          <div className="row between">
            <div className="section-title">已授权远程设备</div>
            <span className="chip">{current.devices.length} 台</span>
          </div>
          {current.devices.length === 0 ? (
            <EmptyState
              title="暂无已授权设备"
              hint="配对成功后，设备会出现在此处，可随时一键吊销权限。"
            />
          ) : (
            <div className="device-list">
              {current.devices.map((device) => (
                <div className="device-card" key={device.deviceId}>
                  <div className="row top">
                    <Wifi size={15} aria-hidden="true" />
                    <div className="col" style={{ gap: 2 }}>
                      <strong>{device.label || device.deviceId}</strong>
                      <span className="small muted">
                        {device.userAgentSummary || '未知客户端'} · 最近活动 {formatTime(device.lastSeenAt)}
                      </span>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn danger sm"
                    onClick={() => void revokeDevice(device.deviceId, device.label)}
                  >
                    <Trash2 size={13} aria-hidden="true" />
                    吊销权限
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}

export interface RemoteClaimScreenProps {
  readonly status: RemoteStatus;
  readonly pairToken?: string | null;
  readonly onClaimed: (options?: { readonly clearPairParam?: boolean }) => void | Promise<void>;
}

export function RemoteClaimScreen(props: RemoteClaimScreenProps): React.ReactElement {
  const [code, setCode] = React.useState('');
  const [deviceLabel, setDeviceLabel] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const submitClaim = async (): Promise<void> => {
    setError(null);
    const trimmedCode = code.trim().toUpperCase();
    const label = deviceLabel.trim();
    setBusy(true);
    try {
      const payload = props.pairToken
        ? {
            token: props.pairToken,
            ...(label.length > 0 ? { deviceLabel: label } : {})
          }
        : {
            code: trimmedCode,
            ...(label.length > 0 ? { deviceLabel: label } : {})
          };
      await apiRequest<PairingClaimResponse>('POST', '/api/remote/pairings/claim', payload);
      await props.onClaimed({ clearPairParam: Boolean(props.pairToken) });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const claimByCode = async (): Promise<void> => {
    if (!/^[A-Z0-9]{6}$/.test(code.trim().toUpperCase())) {
      setError('请输入 6 位大写字母数字配对短码');
      return;
    }
    await submitClaim();
  };

  return (
    <div className="claim-screen">
      <div className="claim-card">
        <div className="claim-brand">
          <img src="/icons/sidera-icon.svg" alt="SIDERA" />
          <div>
            <h1>SIDERA 手机远程连接</h1>
            <p>{props.status.machineLabel || '宿主机工作台'}</p>
          </div>
        </div>

        {!props.status.remoteEnabled ? (
          <div className="compat-banner bad">
            <Lock size={15} aria-hidden="true" />
            <div>宿主机当前已关闭远程访问，请在电脑端「手机远程连接」中开启后再配对。</div>
          </div>
        ) : null}

        {props.pairToken ? (
          <div className="card soft">
            <div className="card-title">
              <QrCode size={15} aria-hidden="true" />
              已检测到扫码配对令牌
            </div>
            <div className="small muted">点击下方按钮即可一次性认领该远程设备会话。</div>
            <button
              type="button"
              className="btn primary block"
              disabled={busy || !props.status.remoteEnabled}
              onClick={() => void submitClaim()}
            >
              {busy ? '配对中…' : '使用扫码令牌完成配对'}
            </button>
          </div>
        ) : null}

        <div className="field">
          <label htmlFor="claim-device-label">设备名称</label>
          <input
            id="claim-device-label"
            className="input"
            aria-label="设备名称"
            placeholder="我的 iPhone"
            value={deviceLabel}
            onChange={(event) => setDeviceLabel(event.target.value)}
          />
        </div>

        {!props.pairToken ? (
          <>
            <div className="field">
              <label htmlFor="claim-code">6 位配对短码</label>
              <input
                id="claim-code"
                className="input claim-code-input"
                aria-label="6 位配对短码"
                inputMode="text"
                autoCapitalize="characters"
                autoComplete="off"
                maxLength={6}
                placeholder="ABC123"
                value={code}
                onChange={(event) => setCode(event.target.value.toUpperCase())}
              />
            </div>
            <button
              type="button"
              className="btn primary block"
              disabled={busy || !props.status.remoteEnabled}
              onClick={() => void claimByCode()}
            >
              {busy ? <Spinner label="正在配对…" /> : '使用配对码连接'}
            </button>
          </>
        ) : null}

        {error ? (
          <div className="compat-banner bad" role="alert">
            {error}
          </div>
        ) : null}

        <div className="small muted">
          <LogOut size={12} aria-hidden="true" /> 配对成功后将签发 30 天 HttpOnly 会话 Cookie，手机端仅拥有对话与任务空间访问权限，无法修改宿主机可执行路径或密钥。
        </div>
      </div>
    </div>
  );
}
