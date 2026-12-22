import { useState } from 'react';
import { active, api, by, Modal, ModalFoot, useApp } from './core';
import { roleBody, RoleSummary, Save, toggle, trim } from './studio-primitives';

export function Assign({
  xs
}: any) {
  const {
      roles,
      close,
      refresh
    } = useApp(),
    [sel, S] = useState(() => roles.filter((r: any) => xs.every((x: any) => by(r.resources, 'resourceId', x.resourceId))));
  return <Modal title="分配给智能体" close={close}><div className="choiceList">{roles.filter(active).map((r: any) => <label className="choiceRow" key={r.roleId}><input type="checkbox" checked={sel.includes(r)} onChange={() => S((prev: any[]) => toggle(prev, r))} /><RoleSummary role={r} /></label>)}</div><ModalFoot close={close} left={<small>已选 {sel.filter(active).length} 个智能体</small>}><Save on={async () => {
      for (const r of roles.filter(active)) {
        let resources = r.resources.filter((v: any) => !by(xs, 'resourceId', v.resourceId));
        if (sel.includes(r)) {if (xs.every((x: any) => by(r.resources, 'resourceId', x.resourceId)?.revision === x.revision)) continue; resources.push(...xs.map((x: any) => trim(x, 'resourceId revision')));} else if (!xs.every((x: any) => by(r.resources, 'resourceId', x.resourceId))) continue;
        await api('roles/' + r.roleId, {
          ...roleBody(r),
          resources,
          expectedRevision: r.revision
        }, 'PATCH');
      }
      await refresh();
      close();
    }}>保存分配</Save></ModalFoot></Modal>;
}


export const AssignResourceModal = Assign;
