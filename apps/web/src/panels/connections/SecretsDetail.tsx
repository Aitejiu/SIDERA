import * as React from 'react';
import { KeyRound, Save, ShieldCheck, Trash2 } from 'lucide-react';
import { EmptyState } from '../../shared/ui';

export interface SecretsDetailProps {
  readonly secretKeys: readonly string[];
  readonly newSecretKey: string;
  readonly newSecretValue: string;
  readonly secretBusy: boolean;
  readonly onNewSecretKeyChange: (value: string) => void;
  readonly onNewSecretValueChange: (value: string) => void;
  readonly onSaveSecret: () => void;
  readonly onDeleteSecret: (key: string) => void;
  readonly onMobileBack: () => void;
}

export function SecretsDetail(props: SecretsDetailProps): React.ReactElement {
  return (
    <>
      <div className="detail-head">
        <div className="detail-title-row">
          <div className="detail-title-block">
            <div className="row wrap">
              <button
                type="button"
                className="btn ghost sm mobile-back"
                onClick={props.onMobileBack}
              >
                ‹ 返回
              </button>
              <h2>凭据保险箱 (AES-256-GCM)</h2>
              <span className="chip">{props.secretKeys.length} 个密钥</span>
            </div>
            <div className="detail-subtitle">
              <ShieldCheck size={14} aria-hidden="true" />
              <span>只写管理：可存入、轮换、删除；服务端无任何明文读取接口</span>
            </div>
          </div>
        </div>
      </div>
      <div className="detail-body">
        <div className="card">
          <div className="card-title">
            <KeyRound size={15} aria-hidden="true" />
            存入 / 轮换密钥
          </div>
          <div className="form-grid">
            <div className="field">
              <label htmlFor="secret-key-input">密钥名称 key</label>
              <input
                id="secret-key-input"
                className="input mono"
                value={props.newSecretKey}
                placeholder="例如 OPENAI_API_KEY"
                onChange={(event) => props.onNewSecretKeyChange(event.target.value)}
              />
            </div>
            <div className="field">
              <label htmlFor="secret-value-input">密钥值（仅提交，不回显）</label>
              <input
                id="secret-value-input"
                className="input mono"
                type="password"
                autoComplete="off"
                value={props.newSecretValue}
                placeholder="写入后立即清空"
                onChange={(event) => props.onNewSecretValueChange(event.target.value)}
              />
            </div>
          </div>
          <div className="row wrap">
            <button
              type="button"
              className="btn primary"
              onClick={props.onSaveSecret}
              disabled={props.secretBusy}
            >
              <Save size={14} aria-hidden="true" />
              {props.secretBusy ? '写入中…' : '保存到保险箱'}
            </button>
            <span className="small muted">
              文件以 0600 权限落盘，主密钥本机生成；MCP 服务通过 secretKey 引用。
            </span>
          </div>
        </div>

        <div className="col">
          <div className="section-title">已保存密钥索引</div>
          {props.secretKeys.length === 0 ? (
            <EmptyState
              title="保险箱为空"
              hint="保存第一个密钥后即可在 MCP env / headers 中以 secret 引用。"
            />
          ) : (
            props.secretKeys.map((key) => (
              <div className="secret-row" key={key}>
                <div className="row">
                  <KeyRound size={15} aria-hidden="true" />
                  <span className="mono">{key}</span>
                </div>
                <button
                  type="button"
                  className="btn danger sm"
                  onClick={() => props.onDeleteSecret(key)}
                >
                  <Trash2 size={13} aria-hidden="true" />
                  删除密钥
                </button>
              </div>
            ))
          )}
        </div>
      </div>
    </>
  );
}
