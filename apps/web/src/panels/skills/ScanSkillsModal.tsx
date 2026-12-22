import { useState } from 'react';
import { Scan } from 'lucide-react';
import {
  Alert,
  api,
  Empty,
  matches,
  Modal,
  ModalFoot,
  notice,
  run,
  SearchBox,
  Tabs,
  useApp,
  useGet
} from '../../shared/core';
import { Save, toggle } from '../../shared/studio-primitives';

export function ScanSkills({
  onImported,
  onClose
}: {
  onImported?: (imported: any[]) => void;
  onClose?: () => void;
} = {}) {
  const {
      close,
      refresh,
      remote
    } = useApp(),
    dismiss = onClose ?? close,
    {
      data,
      error
    } = useGet('skills/host-discovered'),
    [q, Q] = useState(''),
    [tab, T] = useState(0),
    [keys, K] = useState<string[]>([]);
  const list: any[] = data ?? [];
  const newItems = list.filter(x => x.importable && x.status === 'new');
  const updatableItems = list.filter(x => x.importable && x.status === 'update_available');
  const filtered = list.filter(
    x =>
      matches(q, x.name, x.description, x.sources) &&
      (!tab || x.status === ['', 'new', 'update_available', 'already_up_to_date'][tab])
  );
  return <Modal title="从本机导入技能" close={dismiss} wide>
  {remote?.authMode!=='paired_device'&&<button type="button" className="browseSkills" onClick={()=>run(async()=>{
    const picked=await api('system/pick-path',{mode:'directory',prompt:'选择技能目录'})
    if(!picked.path)return
    const result=await api('skills/import-directory',{directory:picked.path});
    await refresh();
    onImported?.(result?.imported??[]);
    notice(`已导入 ${result?.imported?.length??1} 个技能`);
    dismiss();
  })}><Scan/>选择本地技能目录</button>}
  <SearchBox q={q} set={Q} hint="搜索技能名称或说明" />
  <Tabs value={tab} on={T} items={['全部', '新发现', '可更新', '已导入']} />
  <div className="line wrap skillQuickSelect">
    <button type="button" className="border" disabled={!newItems.length} onClick={()=>K(prev=>[...new Set([...prev,...newItems.map(x=>x.key)])])}>全选新发现 ({newItems.length})</button>
    <button type="button" className="border" disabled={!updatableItems.length} onClick={()=>K(prev=>[...new Set([...prev,...updatableItems.map(x=>x.key)])])}>全选可更新 ({updatableItems.length})</button>
    <button type="button" disabled={!keys.length} onClick={()=>K([])}>清空选择</button>
  </div>
  <div className="scroll picker choiceList">
    <Alert>{error?.message}</Alert>
    {!error && data === undefined && <Empty>正在扫描本机技能目录…</Empty>}
    {!error && data !== undefined && !filtered.length && <Empty>暂无匹配的本机技能</Empty>}
    {filtered.map(x => {
      const statusClass = !x.importable
        ? 'mcpStatus mcpStatusDisabled'
        : x.status === 'already_up_to_date'
          ? 'mcpStatus mcpStatusImported'
          : 'currentPath';
      const statusLabel = !x.importable
        ? '不可导入'
        : { new: '新发现', update_available: '可更新', already_up_to_date: '已导入' }[x.status] || '不可导入';
      return <label className="choiceRow line skillImportRow" key={x.key}><input type="checkbox" aria-label={'选择 ' + x.name} checked={keys.includes(x.key)} disabled={!x.importable} onChange={() => K(toggle(keys, x.key))} /><span className="grow cut"><b>{x.name}</b><small className="cut">{x.description}</small></span><span className="line skillImportMeta">{!!x.sources?.length && <small className="mcpSourceTag">{x.sources.join(' · ')}</small>}<small className={statusClass}>{statusLabel}</small><small>{x.fileCount} 个文件</small></span></label>;
    })}
  </div>
  <ModalFoot close={dismiss} left={<small>已选 {keys.length} 项</small>}><Save disabled={!keys.length} on={async () => {
      const result = await api('skills/import-host', {
        keys
      });
      await refresh();
      onImported?.(result?.imported ?? []);
      notice(`已导入 ${result?.imported?.length ?? keys.length} 个技能`);
      dismiss();
    }}>导入所选</Save></ModalFoot></Modal>;
}
