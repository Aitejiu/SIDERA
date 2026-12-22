import {askConfirm,ModalFoot,Alert} from '../../shared/core'
import {contextMenu} from '../../shared/ContextMenu'
import {Shelf} from '../../shared/studio-primitives'
import { useEffect, useState } from 'react';
import { Plus, ChevronRight, RefreshCw, KeyRound, Server, Database, Archive, ArchiveRestore, Activity, Trash2, UsersRound, FolderOpen, Scan, SquarePen } from 'lucide-react';
import { Head, Save, useForm, toggle } from '../../shared/studio-primitives';
import { Assign } from '../../shared/AssignResourceModal';
import { api, run, notice, by, matches, Avatar, Icon, Pick, Clip, Tabs, SearchBox, Modal, Empty, useApp, useGet } from '../../shared/core';
import { SystemsMachineList, SystemsMobileBackButton, getPanoramaMachines, getDisplayInfo, machineReachabilityLabel } from '../../shared/panorama-widgets'
import { LevelTrail } from '../../shared/LevelTrail'

const names = ['MCP 服务', 'API 密钥', '记忆连接'];
const joinName = (prefix: string, name: string) => prefix + (/^[A-Za-z]/.test(name) ? ' ' : '') + name;
const mcpName = (x: any) => x?.name || String(x?.resourceId || '').replace(/^mcp:/, '');
export function Connections() {
  const app=useApp()
  const nav=app.nav as any
  const viewSnap=app.navFrame?.entryId&&nav?.snapshot?nav.snapshot(app.navFrame.entryId)??{}:{}
  const {
      keys,roles,mob,
      mem,
      res,
      mcps: appMcps,
      pop,
      refresh,
      federation
    } = app,
    [tab, T] = useState<number>(()=>typeof viewSnap.tab?.connections==='number'?viewSnap.tab.connections:0),
    [q, Q] = useState<string>(()=>typeof viewSnap.search?.connections==='string'?viewSnap.search.connections:''),
    [arch, A] = useState<number>(()=>typeof viewSnap.tab?.connectionsArch==='number'?viewSnap.tab.connectionsArch:0);
  useEffect(()=>{nav?.patchSnapshot?.({search:{connections:q},tab:{connections:tab,connectionsArch:arch}})},[q,tab,arch]);
  const federated=Boolean(federation?.isFederated)
  const panoMachines=federated?getPanoramaMachines(federation):[]
  const activeMachineId=federation?.activeScopeMachineId||federation?.selfMachine?.machineId||''
  const activePanoMachine=panoMachines.find(m=>m.machineId===activeMachineId)||null
  const activeMachineInfo=getDisplayInfo(federation,activeMachineId,activePanoMachine?.label)
  const mcpItems = Array.isArray(appMcps) ? appMcps : (res || []).filter(x => x.kind === 'mcp')
  const items = [mcpItems, keys, mem][tab].filter(x => !!(x.archived || x.revoked || x.revokedAt || x.status === "revoked") === !!arch && matches(q,x.name,x.alias,x.providerId,x.description)),
    I = [Server, KeyRound, Database][tab];
  const create=()=>pop(<Connection tab={tab}/>)
  const scanMcp=()=>pop(<ScanMcp/>)
  const select=v=>{T(v);A(0);Q('');mob(false)}
  const archiveItem=async(x:any)=>{
    if (!await askConfirm(tab===1?{
      title:'吊销 API 密钥「'+x.alias+'」？',description:'吊销后绑定该凭据的请求将立即失效，此操作不可撤销。',tone:'danger',action:'立即吊销'
    }:{title:joinName('归档',names[tab])+'「'+x.name+'」？',description:tab===0?'归档后新回合将不再挂载此 MCP 服务。':'归档后智能体将停止读写此记忆连接。',action:'归档'})) return;
    await api(tab === 0 ? 'connections/mcps/' + encodeURIComponent(mcpName(x)) + '/archive' : tab === 1 ? 'credentials/' + x.credentialId + '/revoke' : 'memory-connections/' + x.connectionId + '/archive', tab === 1 ? {
      expectedVersion: x.version
    } : {
      expectedRevision: x.revision || x.resourceRef?.revision
    });
    await refresh();
  }
  const unarchiveItem=async(x:any)=>{
    if(tab===0) await api('connections/mcps/' + encodeURIComponent(mcpName(x)) + '/unarchive',{expectedRevision:x.revision});
    else if(tab===2) await api('memory-connections/' + x.connectionId + '/unarchive',{expectedRevision:x.revision || x.resourceRef?.revision});
    await refresh();
  }
  const deleteItem=async(x:any)=>{
    if(tab===1) return;
    if(!await askConfirm({title:'永久删除'+names[tab]+'「'+(x.name||x.alias)+'」？',description:tab===0?'永久删除后此 MCP 服务配置将无法恢复。':'永久删除后此记忆连接将无法恢复。',tone:'danger',action:'永久删除'})) return;
    if(tab===0) await api('connections/mcps/' + encodeURIComponent(mcpName(x)),undefined,'DELETE');
    else await api('memory-connections/' + x.connectionId,undefined,'DELETE');
    await refresh();
  }
  const counts=[mcpItems.filter(x=>!x.archived).length,keys.filter(k=>k.status==='active').length,mem.filter(x=>!x.archived).length]
  const credentialsUnknown=Boolean(activePanoMachine&&(activePanoMachine.connectionsSummary?.hasFullVisibility===false||activePanoMachine.connectionsSummary?.credentialCount===null))
  return <><Shelf title="连接与凭据" action={<>{tab===0&&<Icon i={Scan} label="从本机导入 MCP" doIt={scanMcp}/>}<Icon i={Plus} label={joinName('添加',names[tab])} doIt={create}/></>}>
  {federated?<SystemsMachineList section="connections"/>:<div className="shelfList grow scroll">{names.map((name,i)=>{
    const Icon=[Server,KeyRound,Database][i]
    return <div key={i} className="line shelfItem"><button className="grow" aria-pressed={tab===i} onClick={()=>select(i)}><Icon/><span className="grow">{name}</span><small>{counts[i]}</small></button></div>
  })}</div>}</Shelf>
  <main className="studio scroll">{federated&&<div className="fedSystemsDetailHead line wrap"><SystemsMobileBackButton/><span className="grow cut">当前机器：<b>{activeMachineInfo.fullLabel}</b> · {machineReachabilityLabel(activePanoMachine)} · MCP {counts[0]} · 凭据 {credentialsUnknown?'未知':counts[1]} · 记忆 {counts[2]}</span></div>}{!federated&&<LevelTrail className="connTrail" ariaLabel="连接路径" back={{label:'返回连接分类',ariaLabel:'返回连接分类',onClick:()=>app.mob?.(true)}} current={names[tab]}/>}<Head title={names[tab]} sub={federated?`${activeMachineInfo.fullLabel} · 本机工具、访问凭据与长期记忆`:"本机工具、访问凭据与长期记忆"}>{tab===0&&<button type="button" className="border" onClick={scanMcp}><Scan />从本机导入 MCP</button>}<button type="button" className="primary" onClick={create}><Plus />{joinName('新建',names[tab])}</button></Head><div className={federated?'compactTypes fedConnCompactTypes':'compactTypes'}><Tabs bar items={names} value={tab} on={select}/></div><div className="filters line wrap"><SearchBox q={q} set={Q} hint={joinName('搜索',names[tab])} /><div className="grow" /><Tabs value={arch} on={A} items={['当前', tab === 1 ? '已吊销' : '已归档']} /></div>
 {!tab&&!arch&&items.length>0&&<button onClick={()=>run(async()=>{for(const x of items)await probe({resourceId:x.resourceId,revision:x.revision})})}><Activity/>全部测试连接</button>}
 {items.map((x, i) => {
  const mountedCount = roles.filter(r=>!r.archived&&by(r.resources,'resourceId',x.connectionId||x.resourceId)).length;
  const rowMenu = !arch && tab === 0 ? contextMenu([
    [UsersRound, '分配给智能体', () => pop(<Assign xs={[x]} />)],
    [SquarePen, '编辑 MCP 服务', () => pop(<Connection tab={0} item={x} />)],
    [Activity, '测试连接', () => probe({ resourceId: x.resourceId, revision: x.revision })],
    [Archive, joinName('归档', names[tab]), () => archiveItem(x), 'danger']
  ]) : {};
  return <div className="row line wrap connectionRow" key={x.resourceId||x.credentialId||x.connectionId||i} {...rowMenu}><I /><div className="grow"><b>{x.name||x.alias}</b><small>{tab===0?[x.description||x.package?.transport,`${mountedCount} 个智能体已挂载`].filter(Boolean).join(' · '):(x.description||x.providerId||x.package?.transport||x.usage)}</small></div>
 {!arch&&tab===0&&<button type="button" onClick={()=>pop(<Assign xs={[x]}/>)}><UsersRound/>分配给智能体</button>}
 {!arch&&tab===0&&<button type="button" onClick={()=>pop(<Connection tab={0} item={x}/>)}>编辑</button>}
 {!arch&&tab===2&&<button type="button" onClick={()=>pop(<Assign xs={[x.resourceRef||x]}/>)}><UsersRound/>{mountedCount} 个智能体</button>}{tab === 2 ? <button onClick={() => pop(<Memory item={x} />)}>查看记忆</button> : !arch && (tab === 1 ? <button onClick={() => pop(<Connection tab={1} item={x} />)}>轮换</button> : <button onClick={() => run(() => probe({
        resourceId: x.resourceId,
        revision: x.revision
      }))}>测试连接</button>)}{!arch && <button className="connDanger" onClick={() => run(() => archiveItem(x))}><Archive />{tab === 1 ? '吊销' : '归档'}</button>}
 {!!arch && (tab === 0 || tab === 2) && <button type="button" onClick={() => run(() => unarchiveItem(x))}><ArchiveRestore/>恢复</button>}
 {!!arch && (tab === 0 || tab === 2) && (tab === 0 || x.connectionId !== 'mem:default') && <button type="button" className="connDanger" onClick={() => run(() => deleteItem(x))}><Trash2/>永久删除</button>}
 </div>;
 })}
 {!items.length&&<div className="connectionEmpty">
 {q||arch?<Empty>暂无匹配记录</Empty>:<>
 <h2>{['添加 MCP 服务','添加 API 密钥','建立记忆连接'][tab]}</h2>
 {(tab===0?[['本地文件系统','npx',['-y','@modelcontextprotocol/server-filesystem']],['Git 仓库工具','uvx',['mcp-server-git']],['网页抓取','uvx',['mcp-server-fetch']],['远程 HTTP 服务','',[]]]:tab===1?[['模型供应商','model-provider'],['MCP 服务','mcp']]:[['共享记忆库','']]).map(([label,value,args]:any)=>
 <button className="setupChoice" key={label} onClick={()=>pop(<Connection tab={tab} preset={{name:tab===0?label:'',command:value,args:args?.join('\n')||'',purpose:value,http:!value}}/>)}><I/><span className="grow">{label}<small>{tab===0?(value?[value,...args].join(' '):'HTTPS'):tab===1?value:'server-memory'}</small></span><Plus/></button>)}
 </>}</div>}</main></>;
}
function mcpSourceLabel(source: string): string {
  if (source === 'claude-desktop' || source === 'claude-cli' || source === 'claude') return 'Claude';
  if (source === 'codex') return 'Codex';
  if (source === 'cursor') return 'Cursor';
  if (source === 'gemini' || source === 'antigravity') return 'Gemini';
  return source;
}
function ScanMcp() {
  const {
      close,
      refresh
    } = useApp(),
    {
      data,
      error
    } = useGet('mcp/host-discovered'),
    [q, Q] = useState(''),
    [tab, T] = useState(0),
    [keys, K] = useState<string[]>([]);
  const list: any[] = data ?? [];
  const filtered = list.filter(
    x =>
      matches(q, x.name, x.summary, x.source, mcpSourceLabel(x.source)) &&
      (!tab || x.status === ['', 'new', 'already_imported'][tab])
  );
  return <Modal title="从本机导入 MCP" close={close} wide>
  <SearchBox q={q} set={Q} hint="搜索 MCP 服务或来源" />
  <Tabs value={tab} on={T} items={['全部', '新发现', '已导入']} />
  <div className="scroll picker choiceList">
    <Alert>{error?.message}</Alert>
    {!error && data === undefined && <Empty>正在扫描本机 MCP 配置…</Empty>}
    {!error && data !== undefined && !filtered.length && <Empty>暂无匹配的本机 MCP 服务</Empty>}
    {filtered.map(x => {
      const disabled = !x.importable || x.status === 'already_imported';
      const statusClass = !x.importable
        ? 'mcpStatus mcpStatusDisabled'
        : x.status === 'already_imported'
          ? 'mcpStatus mcpStatusImported'
          : 'currentPath';
      const hasMappedKeys = (x.envKeys?.length ?? 0) > 0 || (x.headerKeys?.length ?? 0) > 0;
      const envHint = hasMappedKeys
        ? '含内联凭据 · 导入时已剥离秘密值并保留键名'
        : '含内联凭据 · 导入时已自动剥离秘密值';
      return <label className="choiceRow mcpImportRow" key={x.key}>
        <input
          type="checkbox"
          aria-label={'选择 ' + x.name}
          checked={keys.includes(x.key)}
          disabled={disabled}
          onChange={() => K(toggle(keys, x.key))}
        />
        <span className="grow cut">
          <b className="cut">{x.name}</b>
          <small className="cut">{x.summary}</small>
          {x.hasInlineEnv && <small className="mcpEnvHint">{envHint}</small>}
        </span>
        <span className="mcpImportMeta line">
          <span className="mcpSourceTag">{mcpSourceLabel(x.source)}</span>
          <small className="mcpTransportTag">{String(x.transport || '').toUpperCase()}</small>
          <small className={statusClass}>{!x.importable ? '不可导入' : x.status === 'already_imported' ? '已导入' : '新发现'}</small>
        </span>
      </label>;
    })}
  </div>
  <ModalFoot close={close} left={<small>已选 {keys.length} 项</small>}>
    <Save disabled={!keys.length} on={async () => {
      const result = await api('mcp/import-host', { keys });
      await refresh();
      const created = result?.counts?.created ?? keys.length;
      notice(created > 0 ? `已导入 ${created} 个 MCP 服务` : '所选 MCP 服务均已存在');
      close();
    }}>导入所选</Save>
  </ModalFoot></Modal>;
}
async function probe(body) {
  let r = await api('mcp/probe', body);
  notice(r.message || r.status || r.reasonCode || (r.ok?'连接成功':'未能建立连接'));
}
function Connection({
  tab,
  item,preset
}: any) {
  const {
      close,
      refresh,
      remote
    } = useApp(),
    editingMcp = tab === 0 && Boolean(item),
    initialHttp = editingMcp && item?.package?.transport === 'http' ? 1 : 0,
    [mode, M] = useState(0),
    [http, H] = useState(editingMcp ? initialHttp : preset?.http ? 1 : 0);
  const {
    x,
    patch,
    field
  } = useForm({
    name: item?.alias || '',
    purpose: 'model-provider',
    args: '',...preset,
    ...(editingMcp ? {
      name: item.name,
      http: initialHttp,
      url: item.package?.url || '',
      command: item.package?.command || '',
      args: (item.package?.args || []).join('\n'),
      cwd: item.package?.cwd || '',
      json: JSON.stringify({
        mcpServers: {
          [item.name]: item.package?.transport === 'http'
            ? { type: 'http', url: item.package.url }
            : { command: item.package?.command, args: item.package?.args || [] }
        }
      }, null, 2)
    } : {})
  });
  async function def() {
    const json = mode ? x.json : JSON.stringify({
      mcpServers: {
        [x.name]: http ? {
          url: x.url,
          type: 'http'
        } : {
          command: x.command,
          args: (x.args || '').split('\n').filter(Boolean),
          cwd: x.cwd || undefined
        }
      }
    });
    const entries = (await api('mcp/parse-json', {
      json
    })).servers;
    if (entries.length !== 1) throw Error('请一次配置一个服务');
    return entries[0];
  }
  async function save() {
    if (tab === 1) {
      if (item) await api('credentials/' + item.credentialId + '/secret', {
        expectedVersion: item.version,
        secret: x.secret
      }, 'PUT');else {
        const key = await api('credentials', {
          alias: x.name,
          usage: x.purpose,
          providerId: x.providerId || undefined
        });
        await api('credentials/' + key.credentialId + '/secret', {
          expectedVersion: key.version,
          secret: x.secret
        }, 'PUT');
      }
    } else if (tab === 2) await api('memory-connections', {
      name: x.name,
      description: x.description || '',
      ownership: {
        kind: 'shared'
      }
    });else if (editingMcp) {
      const { definition } = await def();
      await api('connections/mcps/' + encodeURIComponent(mcpName(item)), {
        expectedRevision: item.revision,
        package: definition
      }, 'PUT');
    } else {
      const {
        name,
        definition
      } = await def();
      await api('connections/mcps', {
        name,
        package: definition
      });
    }
    await refresh();
    close();
  }
  return <Modal title={joinName(item ? (tab === 1 ? '轮换' : '编辑') : '新建', names[tab])} close={close}>
 {tab === 0 && <Tabs value={mode} on={M} items={['表单配置', 'JSON 配置']} />}
 {!mode && (!item || editingMcp) && field('name', '名称', editingMcp ? { disabled: true } : {})}
 {tab === 0 ? mode ? field('json', 'MCP JSON', {
      multi: true,
      rows: 10
    }) : <><Tabs value={http} on={H} items={['STDIO', 'HTTP']} />{http ? field('url', '服务地址') : <>{field('command', '启动命令')}{field('args', '参数 · 每行一个', {
          multi: true
        })}<div className="line pathInput">{field('cwd', '工作目录')}{remote?.authMode!=='paired_device'&&<Icon label="选择目录" i={FolderOpen} doIt={()=>run(async()=>{const r=await api('system/pick-path',{mode:'directory',prompt:'选择工作目录'});if(r.path)patch({cwd:r.path})})}/>}</div></>}</> : tab === 1 ? <>{!item && <><label>密钥用途<Pick label="密钥用途" options={[{
          id: 'model-provider',
          label: '模型供应商'
        }, {
          id: 'mcp',
          label: 'MCP 服务'
        }]} value={x.purpose} on={purpose => patch({
          purpose
        })} /></label>{field('providerId', '供应商')}</>}{field('secret', '密钥', {
        type: 'password',
        autoComplete: 'new-password'
      })}</> : field('description', '说明', {
      multi: true
    })}
 <ModalFoot close={close} left={tab === 0 && <button onClick={() => run(async () => probe({
        definition: (await def()).definition
      }))}><Activity />测试连接</button>}><Save disabled={(tab === 1 && (!x.secret || (!item && !x.name?.trim()))) || (tab === 2 && !x.name?.trim()) || (tab === 0 && !mode && ((!item && !x.name?.trim()) || (http ? !x.url?.trim() : !x.command?.trim())))} on={save} /></ModalFoot></Modal>;
}
function Memory({
  item
}: any) {
  const {
      close
    } = useApp(),
    p = 'memory-connections/' + item.connectionId + '/items',
    [tick, U] = useState(0),
    {
      data,
      error
    } = useGet(p, tick),
    {
      x,patch,
      field
    } = useForm({});
  return <Modal title={item.name} sub="记忆条目" close={close}><Alert>{error?.message}</Alert>
 {data?.entities.map(entity=><section className="memoryEntity" key={entity.name}><b>{entity.name}</b><small>{entity.entityType}</small>
 {entity.observations.map(obs=><div className="row line" key={obs}><span className="grow">{obs}</span>
 {!item.archived&&<Icon i={Trash2} label="删除记忆" doIt={()=>run(async()=>{if(await askConfirm({title:'删除这条记忆？',description:'这条记忆将从「'+entity.name+'」中永久移除。',tone:'danger',action:'删除记忆',detail:<blockquote>{obs}</blockquote>})){await api(p+'/delete',{entityName:entity.name,observation:obs});U(tick+1)}})}/>}</div>)}</section>)}
 {data&&!data.entities.length&&<small>暂无记忆</small>}{item.archived?<div className="pathTag">已归档 · 仅供查看</div>:<>{field('entityName', '实体名称')}{field('observation', '记忆内容', {
        multi: true
      })}<ModalFoot close={close}><Save disabled={!x.entityName?.trim()||!x.observation?.trim()} on={async () => {
        await api(p, x);
        patch({entityName:'',observation:''});
        U(tick + 1);
      }}>新增记忆</Save></ModalFoot></>}</Modal>;
}
