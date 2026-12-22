import {askConfirm,ModalFoot,Alert} from './core'
import {contextMenu} from './ContextMenu'
import {Shelf} from './Navigation'
import {useUpdates,Updates,Receipts} from './Updates'
import { useState } from 'react';
import { ChartNoAxesCombined, Plus, ChevronRight, RefreshCw, KeyRound, Server, Database, Archive, ArchiveRestore, Activity, Trash2, UsersRound, FolderOpen, Scan, SquarePen } from 'lucide-react';
import { Head, Save, Editor, Assign, useForm, toggle } from './Studio';
import { api, run, notice, by, matches, Avatar, Icon, Pick, Clip, Tabs, SearchBox, Modal, Empty, useApp, useGet } from './core';
import {UsageTrend} from './UsageTrend'
import { SystemsMachineList, SystemsMobileBackButton, getPanoramaMachines, getDisplayInfo, machineReachabilityLabel } from './federation/PanoramaWidgets'
import semver from 'semver'

function selectVisibleBrandInstallations(installs,pref,bound,selected){
 const version=r=>semver.valid(r.version,true)||semver.coerce(r.version)?.version||'0.0.0'
 const latest=installs.reduce((a,b)=>semver.gt(version(b),version(a))?b:a)
 return installs.filter(r=>r===latest||r.runtimeId===pref||bound.has(r.runtimeId)||r.runtimeId===selected)
   .sort((a,b)=>semver.rcompare(version(a),version(b)))
}

let pendingRuntimeDiagnosticsTab:string|null=null

export function Runtime() {
  const {
      rt,roles,configs,
      key,
      go,
      pop,
      refresh,
      dark,
      prefs,
      federation,
      seed
    } = useApp(),
    [q, Q] = useState(''),
    [filter, F] = useState('全部版本');
  const federated=Boolean(federation?.isFederated)
  const panoMachines=federated?getPanoramaMachines(federation):[]
  const activeMachineId=federation?.activeScopeMachineId||federation?.selfMachine?.machineId||''
  const activePanoMachine=panoMachines.find(m=>m.machineId===activeMachineId)||null
  const activeMachineInfo=getDisplayInfo(federation,activeMachineId,activePanoMachine?.label)
  const kinds = [...new Set<string>(rt.map(r => r.kind))],
    cur = by(rt, 'runtimeId', key),
    kind = cur?.kind||'all'
  const bindings=new Map(configs.filter(c=>!c.archived).map(c=>[c.runtimeConfigId,c.runtimeId]))
  const activeRoles=roles.filter(role=>!role.archived)
  const bound=new Set(activeRoles.map(role=>bindings.get(role.runtimeConfigId)))
  const visible=kinds.flatMap(k=>selectVisibleBrandInstallations(rt.filter(r=>r.kind===k),prefs[k],bound,key))
  const versions = k => visible.filter(r => r.kind === k),
    preferred = k => by(visible, 'runtimeId', prefs[k]) || versions(k)[0]
  const updates=useUpdates(visible)
  const [tab, T] = useState(()=>{
   if(pendingRuntimeDiagnosticsTab&&pendingRuntimeDiagnosticsTab===key){pendingRuntimeDiagnosticsTab=null;return 3}
   return Number(seed?.runtimeTab)||0
  }),
    [mq, M] = useState(''),
    [tick, U] = useState(0);
  const id = cur?.runtimeId,
    p = 'runtimes/' + id;
  const {
    data: auth,error:authError
  } = useGet(cur && tab > 0 ? p + '/auth-status' : undefined, tick);
  const users=k=>activeRoles.filter(role=>versions(k).some(r=>r.runtimeId===bindings.get(role.runtimeConfigId)))
  const src=r=>r.brand.icons?.[dark?'dark':'light']||r.brand.icon
  const register=()=>pop(<Register/>)
  const sync=()=>run(async()=>{await api('runtimes/sync',{});await refresh();notice('已同步本机运行时')})
  const options=kinds.filter(k=>matches(q,preferred(k).brand.name,k)&&(!filter.startsWith('多')||versions(k).length>1)&&(!filter.startsWith('单')||versions(k).length===1))
  const linked=users(kind)
  const models=auth?.models?.filter(m=>matches(mq,m.displayName,m.providerId,m.modelId))||[]
  const rawIssues=(()=>{
   const seen=new Set<string>()
   const list:any[]=[]
   for(const r of (rt as any[])){
    if(r&&(r.healthy===false||r.installed===false)){
     const id=String(r.runtimeId||r.kind||'')
     if(!id||seen.has(id))continue
     seen.add(id)
     list.push({runtimeId:id,kind:r.kind||id,name:r.brand?.name||r.kind||id,reason:r.issueReason||'未检测到可用安装'})
    }
   }
   if(cur&&seen.has(String(cur.runtimeId||''))){
    const hit=list.find(x=>x.runtimeId===cur.runtimeId)
    if(hit){hit.name=cur.brand?.name||hit.name;hit.reason=cur.issueReason||hit.reason}
    return [ ...list.filter(x=>x.runtimeId===cur.runtimeId), ...list.filter(x=>x.runtimeId!==cur.runtimeId) ]
   }
   return list
  })()
  const panoIssueCount=federated&&activePanoMachine?Math.max(Number(activePanoMachine.runtimesSummary?.issueCount??0),Number(activePanoMachine.counts?.runtimeIssueCount??0)):0
  const offlineSnapshot=Boolean(federation?.isOfflineSnapshot)
  const effectiveIssueCount=Math.max(rawIssues.length,panoIssueCount)
  const openDiagnostics=(runtimeId:string)=>{
   T(3)
   if(cur?.runtimeId!==runtimeId){
    pendingRuntimeDiagnosticsTab=runtimeId
    go('runtimes/'+runtimeId)
   }
  }
  const recheck=()=>run(async()=>{
   await api('runtimes/sync',{})
   await refresh()
   await federation?.reloadPanorama?.()
   notice('已重新检测运行时')
  })
  const issuesNode=<RuntimeIssues issues={rawIssues} summaryCount={panoIssueCount} offline={offlineSnapshot} activeRuntimeId={cur?cur.runtimeId:null} activeTab={cur?tab:-1} onDiagnose={openDiagnostics} onRecheck={recheck}/>
  return <><Shelf title="运行时" action={<><Icon i={RefreshCw} label="同步本机运行时" doIt={sync}/><Icon i={Plus} label="登记运行时" doIt={register}/></>}>
  {federated?<SystemsMachineList section="runtimes"/>:<>
  <div className="line shelfItem runtimeAll"><button className="grow" aria-pressed={!cur} onClick={()=>go('runtimes')}><ChartNoAxesCombined/><b>全部运行时汇总</b></button></div>
  {cur&&updates.count>0&&<div className="shelfBatch">{updates.batch}</div>}
  <SearchBox q={q} set={Q} hint="搜索运行时"/>
  <div className="line shelfFilter"><Pick options={['全部版本','多版本','单版本']} value={filter} on={F}/><small>{updates.count?updates.count+' 个可更新':visible.length+' 个安装'}</small></div>
  <div className="scroll grow shelfList">{!options.length&&<Empty>没有匹配的运行时</Empty>}{options.map(k=>{
   const x=preferred(k)
   const installs=versions(k)
   const pending=installs.some(r=>updates.busy(r.runtimeId))
   const status=pending?updates.jobs.some(j=>j.kind===k&&j.status==='running')?'正在更新…':'排队中…':
    installs.some(r=>updates.item(r.runtimeId)?.updateAvailable)?'可更新':''
   return <div className="line shelfItem runtimeItem" key={k}>
   <button className="grow" aria-pressed={kind===k} onClick={()=>go('runtimes/'+x.runtimeId)}>
   <img src={src(x)}/><span className="grow cut"><b>{x.brand.name}</b><small className="cut">{x.version}{versions(k).length>1?' · '+versions(k).length+' 个版本':''}</small></span>
   {status&&<span className="brandUpdate">{status}</span>}</button></div>
  })}</div></>}</Shelf>
  <main className="studio scroll runtimePage">
  {federated&&<div className="fedSystemsDetailHead line wrap"><SystemsMobileBackButton/><span className="grow cut">当前机器：<b>{activeMachineInfo.fullLabel}</b> · {machineReachabilityLabel(activePanoMachine)}</span>{cur&&<button type="button" className="fedBackOverviewBtn" onClick={()=>go('runtimes')}>此机运行时总览</button>}</div>}
  {!cur?(federated?<>
   <header className="runtimeTitle line wrap">
    <div className="grow">
     <div className="line wrap">
      <h1>{activeMachineInfo.fullLabel}</h1>
      <span className={`fedBadge ${activePanoMachine?.online?'ok':'warn'}`}>{machineReachabilityLabel(activePanoMachine)}</span>
     </div>
     <small>{activePanoMachine?`${rt.length} 个运行时安装 · ${updates.count?updates.count+' 项可更新':'已同步此机器运行时'}${effectiveIssueCount>0?` · 异常 ${effectiveIssueCount}`:''}`:'此机器尚未返回运行时数据'}</small>
    </div>
    <div className="line runtimeActions">{updates.button}{updates.batch}</div>
   </header>
   {issuesNode}
   {updates.failed&&<p role="alert">版本检查失败，请重新检查更新</p>}
   {updates.errors.batch&&<p role="alert">{updates.errors.batch}</p>}
   <Receipts jobs={updates.jobs}/>
   <div className="fedRuntimeOverview">
   {!kinds.length?<Empty>此机器尚未登记运行时</Empty>:kinds.map(k=>{
    const x=preferred(k),installs=versions(k)
    return <button type="button" key={k} className="fedRuntimeBrandRow" onClick={()=>go('runtimes/'+x.runtimeId)}>
     <img src={src(x)} alt=""/>
     <span className="grow cut"><b>{x.brand.name}</b><small className="cut">{x.version}{installs.length>1?' · '+installs.length+' 个版本':''}</small></span>
     <ChevronRight aria-hidden="true"/>
    </button>
   })}</div>
   <UsageTrend kind="all"/>
  </>:<><header className="runtimeTitle line wrap"><h1 className="grow">全部运行时汇总</h1>
   <div className="line runtimeActions">{updates.button}{updates.batch}</div>
  </header>
  {!cur&&!federated&&effectiveIssueCount>0&&<div className="runtimeIssuesMeta line wrap"><small>运行时异常 {effectiveIssueCount}</small></div>}
  {issuesNode}
  {updates.failed&&<p role="alert">版本检查失败，请重新检查更新</p>}
  {updates.errors.batch&&<p role="alert">{updates.errors.batch}</p>}
  <Receipts jobs={updates.jobs}/>
  <UsageTrend kind="all"/></>):<>
  <header className="runtimeTitle line wrap">
   <img src={src(cur)} alt=""/>
   <div className="grow">
    <div className="line wrap">
     <h1>{cur.brand.name}</h1>
     <Pick label="安装版本" value={id} on={v=>go('runtimes/'+v)} options={versions(kind).map(r=>({
       id:r.runtimeId,label:r.version+(preferred(kind)===r?' · 首选':'')+(updates.item(r.runtimeId)?.updateAvailable?' ↑':''),
       hint:r.executablePath
     }))}/>
     {preferred(kind)!==cur&&<Save on={async()=>{await api('runtimes/preferences/'+kind,{runtimeId:id},'PUT');await refresh()}}>设为首选</Save>}
    </div>
    <small className="cut" title={cur.executablePath}>{cur.executablePath}</small>
   </div>
   <div className="line runtimeActions">{updates.button}<button className="primary" onClick={()=>pop(<Editor preset={{runtimeId:id}}/>)}><Plus/>新建智能体</button></div>
  </header>
  {issuesNode}
  <Updates updates={updates} id={id}/>
  <div className="runtimeTabs line wrap"><Tabs bar value={tab} on={T} items={['用量概览','账号与认证','模型能力','环境诊断']}/>
  </div>
  {tab===0&&<>
    <UsageTrend kind={kind}/>
    <div className="usageLists">
    <section><div className="line"><b>关联智能体</b><small>{linked.length}</small></div>
    {linked.map(r=><button key={r.roleId} onClick={()=>go('roles/'+r.roleId)}><Avatar role={r}/><span className="grow cut">{r.name}</span><ChevronRight/></button>)}
    {!linked.length&&<button onClick={()=>pop(<Editor preset={{runtimeId:id}}/>)}><Plus/>使用此 CLI 新建智能体</button>}</section>
    </div></>}
  {tab===1&&<div className="accountPanel">
    <div className="line wrap"><h2 className="grow">本机账号</h2><button onClick={()=>U(tick+1)}><RefreshCw/>检查账号与配额</button><button onClick={()=>go('connections')}>管理凭据</button></div>
    {auth?<>{[['供应商',auth.auth?.providerId],['认证状态',auth.auth?.status==='present'?'已连接':auth.auth?.status],['连接数',auth.auth?.connectionCount],['可用模型',auth.models?.length],['上次检查',new Date(auth.checkedAt).toLocaleString()]].map(([label,v])=><div className="line row" key={label}><small className="grow">{label}</small>{v??'–'}</div>)}</>:<Empty>{authError?.message||'正在检查…'}</Empty>}
  </div>}
  {tab===2&&<><div className="line modelSearch"><SearchBox q={mq} set={M} hint="搜索模型或供应商"/><small>{models.length} 个模型</small></div>
   {!models.length&&<Empty>{authError?.message||(auth?'暂无匹配的模型':'正在读取模型…')}</Empty>}
   {models.map((m,i)=><div key={i} className="line row"><div className="grow">{m.displayName||m.modelId} {m.isDefault&&<small className="plus">默认模型</small>}<small>{m.providerId} · {m.modelId}</small></div>
   <small>{m.efforts?.join(' / ')}</small><Icon i={Plus} label={'使用 '+m.modelId+' 新建智能体'} doIt={()=>pop(<Editor preset={{runtimeId:id,model:{providerId:m.providerId,modelId:m.modelId}}}/>)}/></div>)}</>}
  {tab === 3 && <><div className="line">{cur.executablePath}<Clip text={cur.executablePath} /></div>{Object.entries<any>(cur.capabilities).map(([k, v]) => <div className="line row wrap" key={k}><b className="grow">{{version:'版本',metadata:'元信息',session:'会话',move:'会话迁移',execution:'执行',approvals:'审批',resources:'资源',permissionModes:'权限模式',manualCompaction:'手动压缩',interactiveTerminal:'交互终端'}[k]||k}</b><small>{v.reasonCode}</small><span className={v.status === 'supported' ? 'plus' : ''}>{v.status==='supported'?'支持':v.status==='unsupported'?'不支持':v.status}</span></div>)}</>}</>}</main></>;
}
function RuntimeIssues({issues,summaryCount,offline,activeRuntimeId,activeTab,onDiagnose,onRecheck}:any){
 const list:any[]=Array.isArray(issues)?issues:[]
 const summary=Number(summaryCount)||0
 if(!list.length&&summary<=0)return null
 return <section className="runtimeIssues" aria-label="运行时异常">
  {!!list.length&&<div className="runtimeIssuesList">
   {summary>list.length&&<div className="runtimeIssuesMeta line wrap"><small>机器摘要异常 {summary} · 当前可确认 {list.length}</small></div>}
   {list.map((issue:any)=>{
    const isCurrentDiag=activeRuntimeId===issue.runtimeId&&activeTab===3
    return <div className="runtimeIssueRow" key={issue.runtimeId}>
     <span className="runtimeIssueDot" aria-hidden="true"/>
     <b className="runtimeIssueBrand cut" title={issue.name}>{issue.name}</b>
     <span className="runtimeIssueReason">{issue.reason}</span>
     {isCurrentDiag?<small className="runtimeIssueCurrent">当前诊断页</small>:<button type="button" onClick={()=>onDiagnose(issue.runtimeId)}>查看诊断</button>}
    </div>
   })}
  </div>}
  {!list.length&&summary>0&&<div className="runtimeIssuesList">
   <div className="runtimeIssuesEmpty line wrap">
    <span className="grow">机器摘要报告 {summary} 项异常，当前暂无明细</span>
    {offline&&<small>机器离线，暂无诊断明细</small>}
    {!offline&&<button type="button" onClick={onRecheck}>刷新状态</button>}
   </div>
  </div>}
  {!!list.length&&!offline&&<div className="runtimeIssuesActions line">
   <button type="button" onClick={onRecheck}>重新检测</button>
  </div>}
 </section>
}
function Register() {
  const {
      close,
      refresh
    } = useApp(),
    {
      data
    } = useGet('runtime-brands'),
    {
      x,
      patch,
      field
    } = useForm({
      kind: 'opencode'
    });
  return <Modal title="登记运行时" close={close}><label>运行时类型<Pick label="运行时类型" options={Object.values<any>(data || {}).map(x => ({
      label: x.name,
      id: x.kind
    }))} value={x.kind} on={kind => patch({
      kind
    })} /></label>{field('executablePath', '可执行文件路径',{className:'monoPath',placeholder:'/usr/local/bin/cli'})}<ModalFoot close={close}><Save on={async () => {
      await api('runtimes', x);
      await refresh();
      close();
    }}>登记并探测版本</Save></ModalFoot></Modal>;
}
const names = ['MCP 服务', 'API 密钥', '记忆连接'];
const joinName = (prefix: string, name: string) => prefix + (/^[A-Za-z]/.test(name) ? ' ' : '') + name;
export function Connections() {
  const {
      keys,roles,mob,
      mem,
      res,
      pop,
      refresh,
      federation
    } = useApp(),
    [tab, T] = useState(0),
    [q, Q] = useState(''),
    [arch, A] = useState(0);
  const federated=Boolean(federation?.isFederated)
  const panoMachines=federated?getPanoramaMachines(federation):[]
  const activeMachineId=federation?.activeScopeMachineId||federation?.selfMachine?.machineId||''
  const activePanoMachine=panoMachines.find(m=>m.machineId===activeMachineId)||null
  const activeMachineInfo=getDisplayInfo(federation,activeMachineId,activePanoMachine?.label)
  const items = [res.filter(x => x.kind === 'mcp'), keys, mem][tab].filter(x => !!(x.archived || x.revoked || x.revokedAt || x.status === "revoked") === !!arch && matches(q,x.name,x.alias,x.providerId,x.description)),
    I = [Server, KeyRound, Database][tab];
  const create=()=>pop(<Connection tab={tab}/>)
  const scanMcp=()=>pop(<ScanMcp/>)
  const select=v=>{T(v);A(0);Q('');mob(false)}
  const archiveItem=async(x:any)=>{
    if (!await askConfirm(tab===1?{
      title:'吊销 API 密钥「'+x.alias+'」？',description:'吊销后绑定该凭据的请求将立即失效，此操作不可撤销。',tone:'danger',action:'立即吊销'
    }:{title:joinName('归档',names[tab])+'「'+x.name+'」？',description:tab===0?'归档后新回合将不再挂载此 MCP 服务。':'归档后智能体将停止读写此记忆连接。',action:'归档'})) return;
    await api(['resources/' + x.resourceId + '/archive', 'credentials/' + x.credentialId + '/revoke', 'memory-connections/' + x.connectionId + '/archive'][tab], tab === 1 ? {
      expectedVersion: x.version
    } : {
      expectedRevision: x.revision || x.resourceRef?.revision
    });
    await refresh();
  }
  const unarchiveItem=async(x:any)=>{
    if(tab===0) await api('resources/' + x.resourceId + '/unarchive',{expectedRevision:x.revision});
    else if(tab===2) await api('memory-connections/' + x.connectionId + '/unarchive',{expectedRevision:x.revision || x.resourceRef?.revision});
    await refresh();
  }
  const deleteItem=async(x:any)=>{
    if(tab===1) return;
    if(!await askConfirm({title:'永久删除'+names[tab]+'「'+(x.name||x.alias)+'」？',description:tab===0?'永久删除后此 MCP 服务配置将无法恢复。':'永久删除后此记忆连接将无法恢复。',tone:'danger',action:'永久删除'})) return;
    if(tab===0) await api('resources/' + x.resourceId,undefined,'DELETE');
    else await api('memory-connections/' + x.connectionId,undefined,'DELETE');
    await refresh();
  }
  const counts=[res.filter(x=>x.kind==='mcp'&&!x.archived).length,keys.filter(k=>k.status==='active').length,mem.filter(x=>!x.archived).length]
  const credentialsUnknown=Boolean(activePanoMachine&&(activePanoMachine.connectionsSummary?.hasFullVisibility===false||activePanoMachine.connectionsSummary?.credentialCount===null))
  return <><Shelf title="连接与凭据" action={<>{tab===0&&<Icon i={Scan} label="从本机导入 MCP" doIt={scanMcp}/>}<Icon i={Plus} label={joinName('添加',names[tab])} doIt={create}/></>}>
  {federated?<SystemsMachineList section="connections"/>:<div className="shelfList grow scroll">{names.map((name,i)=>{
    const Icon=[Server,KeyRound,Database][i]
    return <div key={i} className="line shelfItem"><button className="grow" aria-pressed={tab===i} onClick={()=>select(i)}><Icon/><span className="grow">{name}</span><small>{counts[i]}</small></button></div>
  })}</div>}</Shelf>
  <main className="studio scroll">{federated&&<div className="fedSystemsDetailHead line wrap"><SystemsMobileBackButton/><span className="grow cut">当前机器：<b>{activeMachineInfo.fullLabel}</b> · {machineReachabilityLabel(activePanoMachine)} · MCP {counts[0]} · 凭据 {credentialsUnknown?'未知':counts[1]} · 记忆 {counts[2]}</span></div>}<Head title={names[tab]} sub={federated?`${activeMachineInfo.fullLabel} · 本机工具、访问凭据与长期记忆`:"本机工具、访问凭据与长期记忆"}>{tab===0&&<button type="button" className="border" onClick={scanMcp}><Scan />从本机导入 MCP</button>}<button type="button" className="primary" onClick={create}><Plus />{joinName('新建',names[tab])}</button></Head><div className={federated?'compactTypes fedConnCompactTypes':'compactTypes'}><Tabs bar items={names} value={tab} on={select}/></div><div className="filters line wrap"><SearchBox q={q} set={Q} hint={joinName('搜索',names[tab])} /><div className="grow" /><Tabs value={arch} on={A} items={['当前', tab === 1 ? '已吊销' : '已归档']} /></div>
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
      await api('resources/' + item.resourceId + '/package', {
        expectedRevision: item.revision,
        package: definition
      }, 'PUT');
    } else {
      const {
        name,
        definition
      } = await def();
      const resource = await api('resources', {
        kind: 'mcp',
        name,
        description: '',
        ownership: {
          kind: 'shared'
        },
        configuration: {}
      });
      await api('resources/' + resource.resourceId + '/package', {
        expectedRevision: resource.revision,
        package: definition
      }, 'PUT');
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
