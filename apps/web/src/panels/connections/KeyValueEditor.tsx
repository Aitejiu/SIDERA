import * as React from 'react';
import { Plus, X } from 'lucide-react';
import { Pick, type PickOption } from '../../shared/ui';
import { makeRow, type KeyValueRow } from './mcpTemplates';

export interface KeyValueEditorProps {
  readonly title: string;
  readonly keyLabel: string;
  readonly rows: readonly KeyValueRow[];
  readonly secretKeys: readonly string[];
  readonly onChange: (rows: KeyValueRow[]) => void;
}

const MODE_OPTIONS: readonly PickOption<'literal' | 'secret'>[] = [
  { value: 'literal', label: '明文 literal' },
  { value: 'secret', label: '密钥引用 secret' }
];

export function KeyValueEditor(props: KeyValueEditorProps): React.ReactElement {
  const updateRow = (id: string, patch: Partial<KeyValueRow>): void => {
    props.onChange(props.rows.map((row) => (row.id === id ? { ...row, ...patch } : row)));
  };
  const removeRow = (id: string): void => {
    props.onChange(props.rows.filter((row) => row.id !== id));
  };

  return (
    <div className="kv-editor">
      <div className="row between wrap">
        <span className="section-title">{props.title}</span>
        <button
          type="button"
          className="btn subtle sm"
          onClick={() => props.onChange([...props.rows, makeRow()])}
        >
          <Plus size={13} aria-hidden="true" />
          添加一行
        </button>
      </div>
      {props.rows.length === 0 ? (
        <span className="field-hint">
          暂无条目，可添加 {props.keyLabel} 与字面值或保险箱密钥引用。
        </span>
      ) : (
        <div className="kv-list">
          <div className="kv-row header">
            <span>{props.keyLabel}</span>
            <span>绑定方式 / 值</span>
            <span />
          </div>
          {props.rows.map((row) => (
            <div className="kv-row" key={row.id}>
              <input
                className="input mono"
                aria-label={`${props.keyLabel}名称`}
                placeholder={props.keyLabel}
                value={row.key}
                onChange={(event) => updateRow(row.id, { key: event.target.value })}
              />
              <div className="row">
                <div style={{ width: 150, flex: '0 0 auto', maxWidth: '48%' }}>
                  <Pick
                    ariaLabel={`${props.keyLabel} 绑定类型`}
                    value={row.mode}
                    options={MODE_OPTIONS}
                    onChange={(value) => updateRow(row.id, { mode: value })}
                  />
                </div>
                {row.mode === 'secret' ? (
                  <input
                    className="input mono grow"
                    aria-label={`${props.keyLabel} 密钥引用`}
                    placeholder="secretKey（来自凭据保险箱）"
                    list="secret-key-suggestions"
                    value={row.secretKey}
                    onChange={(event) => updateRow(row.id, { secretKey: event.target.value })}
                  />
                ) : (
                  <input
                    className="input mono grow"
                    aria-label={`${props.keyLabel} 字面值`}
                    placeholder="literal value"
                    value={row.value}
                    onChange={(event) => updateRow(row.id, { value: event.target.value })}
                  />
                )}
              </div>
              <button
                type="button"
                className="icon-btn"
                aria-label="删除条目"
                onClick={() => removeRow(row.id)}
              >
                <X size={14} aria-hidden="true" />
              </button>
            </div>
          ))}
        </div>
      )}
      <datalist id="secret-key-suggestions">
        {props.secretKeys.map((key) => (
          <option key={key} value={key} />
        ))}
      </datalist>
    </div>
  );
}
