import { useEffect, useState } from 'react';
import { File } from 'lucide-react';
import {
  api,
  askConfirm,
  Avatar,
  Empty,
  Field,
  notice,
  Pick,
  Tabs,
  useApp,
  useGet
} from '../../shared/core';
import { Rich } from '../../shared/Rich';
import { Save } from '../../shared/studio-primitives';

export function SkillDetail({ item, users, onDirtyChange }: any) {
  const app = useApp();
  const { refresh, go, seed } = app;
  const slug =
    item.slug || item.configuration?.slug || String(item.resourceId || '').replace(/^skill:/, '');
  const { data, error } = useGet(
    'skills/' + encodeURIComponent(slug) + '/package?revision=' + item.revision
  );
  const [i, I] = useState(0),
    [edit, E] = useState(0),
    [files, F] = useState<any[]>([]);
  const [baseRevision, B] = useState(item.revision);
  useEffect(() => {
    if (!data || edit) return;
    F(data.files);
    if (seed.editing && !files.length) E(1);
    B(item.revision);
    I((old) => (old < data.files.length ? old : 0));
  }, [data, edit]);
  const file = files[i],
    binary = file?.encoding !== 'utf8';
  const dirty = JSON.stringify(files) !== JSON.stringify(data?.files);
  useEffect(() => {
    const next = Boolean(data && edit && dirty);
    onDirtyChange?.(next);
    app.setFormDirty?.(next);
  }, [data, edit, dirty, onDirtyChange]);
  useEffect(() => () => { app.setFormDirty?.(false); }, []);
  const choose = (j: number) => {
    I(j);
  };
  return (
    <div className="roleGrid">
      <div className="form skillDocument">
        <p>{item.description}</p>
        <div className="line wrap">
          <div className="grow">
            <Pick
              label="浏览技能文件"
              options={files.map((f, j) => ({ id: j, label: f.path }))}
              value={i}
              on={choose}
            />
          </div>
          {!item.archived && (
            <Tabs
              items={['预览', '源码编辑']}
              value={edit}
              on={async (v: number) => {
                if (
                  !v &&
                  dirty &&
                  !(await askConfirm({
                    title: '放弃未保存的修改？',
                    description: '切换回预览将丢弃当前编辑器中尚未保存的改动。',
                    tone: 'danger',
                    action: '放弃修改'
                  }))
                ) {
                  return;
                }
                E(v);
              }}
            />
          )}
        </div>
        {error ? (
          <Empty>{error.message}</Empty>
        ) : !file ? (
          <Empty>正在加载…</Empty>
        ) : binary ? (
          <Empty>二进制文件</Empty>
        ) : edit ? (
          <Field
            label=""
            multi
            rows={19}
            value={file.content}
            on={(content: string) =>
              F(files.map((f, j) => (j === i ? { ...f, content } : f)))
            }
          />
        ) : file.path.endsWith('.md') ? (
          <Rich text={file.content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '')} />
        ) : (
          <pre>{file.content}</pre>
        )}
        {!!edit && (
          <footer className="line">
            <span className="grow" />
            <Save
              disabled={!dirty || !files.length || item.archived}
              on={async () => {
                await api(
                  'skills/' + encodeURIComponent(slug) + '/package',
                  {
                    expectedRevision: baseRevision,
                    package: {
                      format: 'sidera-skill-v1',
                      files
                    }
                  },
                  'PUT'
                );
                await refresh();
                E(0);
                notice('技能已保存');
              }}
            >
              保存文件包
            </Save>
          </footer>
        )}
      </div>
      <div className="related">
        <b>文件包 · {item.package?.totalBytes || 0} B</b>
        {files.map((f, j) => (
          <button
            key={f.path}
            aria-pressed={j === i}
            title={f.path}
            onClick={() => choose(j)}
          >
            <File />
            <span className="cut">{f.path}</span>
          </button>
        ))}
        <b>使用此技能</b>
        {users.map((r: any) => (
          <button key={r.roleId} onClick={() => go('roles/' + r.roleId)}>
            <Avatar role={r} />
            {r.name}
          </button>
        ))}
        {!users.length && <small>暂未分配</small>}
      </div>
    </div>
  );
}
