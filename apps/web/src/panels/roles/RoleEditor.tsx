import { useEffect, useRef, useState } from 'react';
import { Blocks, Check, ChevronRight, MessageSquare, RefreshCw, Scan } from 'lucide-react';
import {
  active,
  api,
  Avatar,
  by,
  Empty,
  Field,
  Icon,
  id,
  matches,
  Modal,
  modes,
  notice,
  Pick,
  pixelAvatars,
  Pop,
  run,
  SearchBox,
  Tabs,
  useApp,
  useGet
} from '../../shared/core';
import { Rich } from '../../shared/Rich';
import { roleBody, Save, trim, useForm } from '../../shared/studio-primitives';
import { ROLE_PRESETS, type RolePreset } from './rolePresets';

export function Editor({
  item,
  copy,
  preset,
  onDirtyChange,
  renderScanSkills
}: any) {
  const app = useApp();
  const {
    go,
    chats,
    prefs,
    rt,
    res,
    close,
    refresh,
    fresh,
    keys
  } = app;
  const initial = item || copy || {};
  const [tick, U] = useState(0),
    [mode, M] = useState(0),
    [tab, T] = useState(0),
    [prev, V] = useState(0),
    [q, Q] = useState(''),
    [attached, A] = useState(0),
    [request, R] = useState(''),
    [generation, G] = useState(''),
    [activePreset, setActivePreset] = useState(''),
    [scanOpen, setScanOpen] = useState(false);
  const {
    x,
    field,
    patch
  } = useForm({
    resources: [],
    ...initial,
    runtimeId: initial.runtimeId || prefs?.[rt?.[0]?.kind] || rt?.[0]?.runtimeId,
    authSource: initial.authSource ?? (item ? undefined : 'native_current'),
    credentialIds: initial.credentialIds || [],
    model: initial.model ?? undefined,
    thinking: initial.thinking ?? undefined,
    studioAuthority: Boolean(initial.studioAuthority),
    ...preset,
    name: copy ? copy.name + ' 副本' : initial.name || preset?.name
  });
  const cfg = x,
    runtime = by(rt || [], 'runtimeId', cfg?.runtimeId);
  const initialDirtySnapshotRef = useRef<string | null>(null);
  if (initialDirtySnapshotRef.current === null) initialDirtySnapshotRef.current = JSON.stringify(x);
  useEffect(() => {
    const dirty = JSON.stringify(x) !== initialDirtySnapshotRef.current;
    if (onDirtyChange) onDirtyChange(dirty);
    app.setFormDirty?.(dirty);
  }, [x, onDirtyChange]);
  useEffect(() => () => { app.setFormDirty?.(false); }, []);
  const auth = useGet(runtime && 'runtimes/' + runtime.runtimeId + '/auth-status', tick).data;
  useEffect(() => {
    const m = auth?.models?.find((m: any) => m.isDefault);
    if (!x.model && m && (!item || initial.runtimeId !== x.runtimeId)) {
      patch({ model: trim(m, 'providerId modelId') });
    }
  }, [auth, x.runtimeId]);
  const selected = auth?.models?.find(
    (m: any) => m.providerId === x.model?.providerId && m.modelId === x.model?.modelId
  );
  const choices = (res || []).filter(
    (o: any) =>
      o.kind === (tab === 3 ? 'mcp' : 'skill') &&
      active(o) &&
      matches(q, o.name, o.description) &&
      (!attached || by(x.resources, 'resourceId', o.resourceId))
  );
  const openScanSkills = (onImported?: (items: any[]) => void) => {
    if (typeof renderScanSkills === 'function') {
      setScanOpen(true);
      return;
    }
    app.openScanSkills?.(onImported);
  };
  async function save(chat = false) {
    const payload = {
      ...roleBody(x),
      runtimeId: x.runtimeId,
      authSource: x.authSource || 'native_current',
      credentialIds: x.credentialIds || [],
      model: x.model ?? null,
      thinking: x.thinking ?? null,
      permissionMode: item ? (x.permissionMode || null) : x.permissionMode,
      expectedRevision: item?.revision
    };
    const out = await api(
      item ? 'roles/' + item.roleId : 'roles',
      payload,
      item ? 'PATCH' : 'POST'
    );
    await refresh();
    close();
    notice('智能体已保存');
    if (chat) fresh(out.roleId);
    else go('roles/' + out.roleId);
  }
  async function build() {
    const p = 'agent-builder/turns',
      a = await api(p, {
        sessionId: id(),
        operationId: id(),
        runtimeId: runtime?.runtimeId,
        authSource: cfg.authSource,
        credentialId: cfg.credentialIds?.[0],
        model: cfg.model,
        userRequest: request
      });
    G(a.executionId);
    try {
      for (let i = 0; i < 180; i++) {
        await new Promise((r) => setTimeout(r, 1200));
        let v = await api(p + '/' + a.executionId);
        if (v.draft) {
          patch(trim(v.draft, 'name description instructions'));
          return;
        }
        if (v.errorMessage || v.draftParseFailed || ['failed', 'interrupted'].includes(v.state)) {
          throw Error(v.errorMessage || '未生成有效草案');
        }
      }
      throw Error('生成仍在进行');
    } finally {
      G('');
    }
  }
  const changeRuntime = (runtimeId: string) =>
    patch({
      runtimeId,
      model: undefined,
      thinking: undefined,
      permissionMode: undefined,
      authSource: 'native_current',
      credentialIds: []
    });
  const applyPreset = (p: RolePreset) => {
    setActivePreset(p.id);
    let permissionMode = p.permissionMode;
    if (permissionMode && runtime) {
      const modeOpt = modes(runtime).find((m: any) => m.id === permissionMode);
      if (!modeOpt || modeOpt.disabled) {
        permissionMode = undefined;
        notice(
          p.permissionMode === 'plan'
            ? '当前运行环境不支持只读规划权限，已设为跟随运行时'
            : `当前运行环境不支持${modeOpt?.label || p.permissionMode}权限，已设为跟随运行时`
        );
      }
    }
    patch({
      name: p.name,
      avatar: p.avatar,
      description: p.description,
      permissionMode,
      studioAuthority: Boolean(p.studioAuthority),
      instructions: p.instructions
    });
  };
  const recent = (chats || []).filter(
    (c: any) => c.roleId === item?.roleId && c.status !== 'archived'
  );
  const scanNode =
    scanOpen && typeof renderScanSkills === 'function'
      ? renderScanSkills({
          onImported: () => undefined,
          onClose: () => setScanOpen(false)
        })
      : null;
  const form = (
    <>
      {!item && (
        <>
          <Tabs items={['快速创建', 'AI 帮我创建']} value={mode} on={M} />
          {mode === 0 && !copy && (
            <div className="rolePresetBar">
              <small>协作职能模板（一键预填）</small>
              <div className="rolePresetList">
                {ROLE_PRESETS.map((p) => (
                  <button
                    type="button"
                    key={p.id}
                    className="rolePresetBtn"
                    title={p.description}
                    aria-pressed={activePreset === p.id}
                    onClick={() => applyPreset(p)}
                  >
                    <Avatar role={{ avatar: p.avatar, name: p.name }} />
                    <span>{p.name}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
          {mode === 1 && (
            <>
              <Field multi label="希望智能体完成什么？" value={request} on={R} />
              <Save disabled={!request} on={build}>
                生成草案
              </Save>
              {generation && (
                <button
                  onClick={() =>
                    run(() =>
                      api('agent-builder/turns/' + generation + '/interrupt', {
                        operationId: id()
                      })
                    )
                  }
                >
                  停止生成
                </button>
              )}
            </>
          )}
        </>
      )}
      <Tabs
        bar
        items={[
          '通用与模型',
          '角色指令',
          ...['skill', 'mcp'].map(
            (k, i) =>
              (i ? 'MCP' : '技能') +
              ' ' +
              x.resources.filter((v: any) => by(res || [], 'resourceId', v.resourceId)?.kind === k)
                .length
          )
        ]}
        value={tab}
        on={(v: number) => {
          T(v);
          Q('');
          A(0);
        }}
      />
      {!tab && (
        <>
          <div className="identity line">
            <Pop
              width={328}
              button={
                <button title="选择头像" aria-label="选择头像">
                  <Avatar role={x} />
                </button>
              }
            >
              {(done: () => void) => (
                <div className="avatarLibrary">
                  <b>魔法赛博角色库</b>
                  <div className="pixelGrid">
                    {pixelAvatars.map(([key, label, hint]) => {
                      const avatar = 'pixel:' + key;
                      return (
                        <button
                          key={key}
                          title={hint}
                          aria-pressed={x.avatar === avatar}
                          onClick={() => {
                            patch({ avatar });
                            done();
                          }}
                        >
                          <Avatar role={{ avatar }} />
                          {label}
                        </button>
                      );
                    })}
                  </div>
                  <b>简约符号</b>
                  <div className="avatarGrid">
                    {['⚡', '🧠', '💡', '🧩', '🔧', '📝', '🔍', '💻'].map((e) => (
                      <button key={e} onClick={() => { patch({ avatar: 'emoji:' + e + ':blue' }); done(); }}>
                        {e}
                      </button>
                    ))}
                    <button onClick={() => { patch({ avatar: item ? null : undefined }); done(); }}>
                      恢复默认
                    </button>
                  </div>
                </div>
              )}
            </Pop>
            <div className="grow">{field('name', '名称', { placeholder: '智能体名称' })}</div>
          </div>
          {field('description', '职责简介', { multi: true, rows: 2 })}
          <div className="line sectionLabel">
            <b className="grow">运行与权限</b>
            <Icon i={RefreshCw} label="重新检查模型" doIt={() => U((n) => n + 1)} />
          </div>
          <div className="twocol">
            <label>
              运行环境
              <Pick
                label="运行环境"
                options={(rt || [])
                  .filter((r: any, i: number) => rt.findIndex((x: any) => x.kind === r.kind) === i)
                  .map((r: any) => ({ id: r.kind, label: r.brand.name }))}
                value={runtime?.kind}
                on={(kind: string) =>
                  changeRuntime(prefs?.[kind] || rt.find((r: any) => r.kind === kind).runtimeId)
                }
              />
            </label>
            <label>
              已安装版本
              <Pick
                label="已安装版本"
                options={(rt || [])
                  .filter((r: any) => r.kind === runtime?.kind)
                  .map((r: any) => ({
                    id: r.runtimeId,
                    label: r.version + (prefs?.[r.kind] === r.runtimeId ? ' · 首选' : ''),
                    hint: r.executablePath
                  }))}
                value={x.runtimeId}
                on={changeRuntime}
              />
            </label>
          </div>
          <label>
            模型
            <Pick
              label="选择模型"
              options={[
                ...(auth?.models || []).map((o: any) => ({
                  id: o.providerId + '/' + o.modelId,
                  label: o.displayName || o.modelId,
                  hint: o.providerId,
                  m: o
                }))
              ]}
              value={cfg.model ? cfg.model.providerId + '/' + cfg.model.modelId : ''}
              on={(_: any, o: any) =>
                patch({
                  model: o.m ? trim(o.m, 'providerId modelId') : undefined,
                  thinking: undefined
                })
              }
            />
          </label>
          <div className="twocol">
            <label>
              思考强度
              <Pick
                label="思考强度"
                options={['默认', ...(selected?.efforts || [])]}
                value={x.thinking?.variant || '默认'}
                on={(v: string) =>
                  patch({
                    thinking: v === '默认' ? undefined : { variant: v }
                  })
                }
              />
            </label>
            <label>
              默认权限
              <Pick
                label="默认权限"
                options={[{ id: '', label: '跟随运行时' }, ...modes(runtime).filter((m: any) => !m.disabled)]}
                value={x.permissionMode || ''}
                on={(v: string) => patch({ permissionMode: v || undefined })}
              />
            </label>
          </div>
          <label>
            认证来源
            <Pick
              label="认证来源"
              options={[
                { id: '', label: '本机账号' },
                ...(keys || [])
                  .filter((a: any) => a.status === 'active' && a.usage === 'model-provider')
                  .map((a: any) => ({ id: a.credentialId, label: a.alias }))
              ]}
              value={x.credentialIds?.[0] || ''}
              on={(v: string) =>
                patch({
                  credentialIds: v ? [v] : [],
                  authSource: v ? 'workbench_credential' : 'native_current'
                })
              }
            />
          </label>
          <label className="line authorityChoice">
            <input
              type="checkbox"
              checked={!!x.studioAuthority}
              disabled={item?.archived}
              onChange={(e) => patch({ studioAuthority: e.target.checked })}
            />
            <span className="grow">
              <b>允许管理工作台与编排角色（Manager 全权限）</b>
              <small>
                开启后，该智能体可在顶级会话中通过 CLI 创建、更新或归档角色，并挂载技能与 MCP（受 plan
                只读与子任务深度限制保护）。
              </small>
            </span>
          </label>
        </>
      )}
      {tab === 1 && (
        <>
          <div className="line">
            <Tabs items={['编辑', '预览']} value={prev} on={V} />
            <button
              onClick={() =>
                patch({
                  instructions:
                    (x.instructions || '') +
                    '\n## 角色\n' +
                    (x.name || '') +
                    '\n## 目标\n\n## 工作边界\n\n## 交付格式\n'
                })
              }
            >
              插入角色模板
            </button>
          </div>
          {prev ? (
            <Rich text={x.instructions} />
          ) : (
            field('instructions', '角色指令', { multi: true, rows: 12 })
          )}
        </>
      )}
      {tab >= 2 && (
        <>
          <div className="line wrap">
            <SearchBox q={q} set={Q} hint={'搜索' + (tab === 2 ? '技能' : 'MCP 服务')} />
            <Tabs items={['全部', '已启用']} value={attached} on={A} />
          </div>
          <small className="resourceIsoHint">按需隔离挂载：智能体运行时仅可见已启用项</small>
          {choices.map((o: any) => {
            const mounted = by(x.resources, 'resourceId', o.resourceId);
            return (
              <div className="line resourceMountRow" key={o.resourceId}>
                <button
                  type="button"
                  className="grow resourceMountBtn"
                  aria-pressed={!!mounted}
                  disabled={item?.archived}
                  onClick={() =>
                    patch({
                      resources: mounted
                        ? x.resources.filter((r: any) => r !== mounted)
                        : [...x.resources, trim(o, 'resourceId revision')]
                    })
                  }
                >
                  {mounted && <Check className="resourceMountCheck" />}
                  <span className="grow cut">
                    <b>{o.name}</b>
                    {o.description && <small className="cut">{o.description}</small>}
                  </span>
                  <small className="resourceMountState">{mounted ? '已启用' : '未启用'}</small>
                </button>
                {item && (
                  <button
                    type="button"
                    className="resourceJumpBtn"
                    title={'查看 ' + o.name}
                    aria-label={'查看 ' + o.name}
                    onClick={() =>
                      go(tab === 2 ? 'skills/' + o.resourceId : 'connections')
                    }
                  >
                    <ChevronRight />
                  </button>
                )}
              </div>
            );
          })}
          {!choices.length && (
            <Empty>
              {attached
                ? '暂未启用任何' + (tab === 2 ? '技能' : 'MCP 服务')
                : '暂无匹配的' + (tab === 2 ? '技能' : 'MCP 服务')}
            </Empty>
          )}
          <div className="line wrap">
            <button type="button" onClick={() => go(tab === 2 ? 'skills' : 'connections')}>
              管理{tab === 2 ? '技能' : 'MCP 服务'}
              <ChevronRight />
            </button>
            {tab === 2 && !item?.archived && (
              <button type="button" className="border" onClick={() => openScanSkills()}>
                <Scan />
                从本机导入技能
              </button>
            )}
          </div>
        </>
      )}
      <footer className={item ? 'line wrap' : 'modalFoot'}>
        <div className="grow" />
        {!item && <button onClick={close}>取消</button>}
        <Save
          disabled={!x.name?.trim() || !runtime || item?.archived}
          on={() => save()}
        >
          {item ? '保存修改' : x.model ? '创建' : '保存草稿'}
        </Save>
        {!item && (
          <Save
            disabled={!x.name?.trim() || !runtime || !x.model}
            on={() => save(true)}
          >
            创建并开始对话
          </Save>
        )}
      </footer>
    </>
  );
  return (
    <>
      {item ? (
        <div className="roleGrid">
          <div className="form editor">{form}</div>
          <div className="related">
            <b>最近对话</b>
            {recent.slice(0, 8).map((c: any) => (
              <button key={c.chatId} onClick={() => go('chats/' + c.chatId)}>
                <MessageSquare />
                <span className="cut">{c.title}</span>
              </button>
            ))}
            {!recent.length && <small>暂无对话</small>}
            <b>已挂载</b>
            {item.resources
              .map((v: any) => by(res || [], 'resourceId', v.resourceId))
              .filter(Boolean)
              .map((r: any) => (
                <button
                  key={r.resourceId}
                  onClick={() => go(r.kind === 'skill' ? 'skills/' + r.resourceId : 'connections')}
                >
                  <Blocks />
                  {r.name}
                </button>
              ))}
            {!item.resources.length && <small>未挂载资源</small>}
          </div>
        </div>
      ) : (
        <Modal wide title="新建智能体" close={close}>
          {form}
        </Modal>
      )}
      {scanNode}
    </>
  );
}
