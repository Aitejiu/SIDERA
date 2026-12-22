import { useState } from 'react';
import { ArrowLeft, Check, Command } from 'lucide-react';
import { Avatar, by, Field, Icon, run, useApp } from './core';

export function Head({
  title,
  sub,
  back,
  children
}: any) {
  const {
    go
  } = useApp();
  return <header className="line wrap heading">{back && <Icon i={ArrowLeft} label="返回" doIt={() => go(back)} />}<div className="grow"><h1>{title}</h1><small>{sub}</small></div>{children}</header>;
}
export function Save({
  on,
  children = '保存',
  disabled = false
}: any) {
  const [busy, B] = useState(false);
  return <button className="primary" disabled={busy || disabled} onClick={() => run(async () => {
    B(true);
    try {
      await on();
    } finally {
      B(false);
    }
  })}><SaveIcon />{busy ? '处理中…' : children}</button>;
}
const SaveIcon = Check;
export const trim = (x: any, ks: string) => Object.fromEntries(ks.split(' ').filter(k => x[k] !== undefined).map(k => [k, x[k]]));
export const roleBody = (x: any) => trim(x, 'name description instructions avatar runtimeId authSource credentialIds resources permissionMode studioAuthority model thinking');

export const toggle = (xs: any[], x: any) => xs.includes(x) ? xs.filter((i: any) => i !== x) : [...xs, x];
export function useForm(initial: any) {
  const [x, S] = useState<any>(initial);
  function patch(obj: any) {
    S((v: any) => ({
      ...v,
      ...obj
    }));
  }
  function field(k: string, label: string, props: any = {}) {
    return <Field label={label} value={x[k]} on={(v: any) => patch({
      [k]: v
    })} {...props} />;
  }
  return {
    x,
    patch,
    field
  };
}
export function RoleSummary({ role }: any) {
  const { rt, configs } = useApp();
  const legacyCfg = Array.isArray(configs)
    ? by(configs, 'runtimeConfigId', role.runtimeConfigId)
    : undefined;
  const runtime = by(rt || [], 'runtimeId', role.runtimeId ?? legacyCfg?.runtimeId);
  return <><Avatar role={role} /><span className="grow cut">{role.name}<small className="cut">{runtime?.brand.name || '未关联'} · {role.model?.modelId || legacyCfg?.model?.modelId || '默认模型'}</small></span></>;
}

export function Shelf({ children, title, action }: any) {
  const app = useApp();
  return <aside className="side shelf">
    <header className="line"><strong className="grow">SIDERA</strong>
      <Icon label="命令面板" i={Command} doIt={app.command} /></header>
    <div className="line shelfTitle"><b className="grow">{title}</b>{action}</div>
    {children}

  </aside>;
}
