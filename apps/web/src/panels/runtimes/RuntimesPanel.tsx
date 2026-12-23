import {askConfirm,ModalFoot,Alert} from '../../shared/core'
import {useUpdates,Updates,Receipts} from './Updates'
import { useEffect, useRef, useState } from 'react';
import { ChartNoAxesCombined, Plus, ChevronRight, ChevronsUpDown, Check, RefreshCw, KeyRound, Server, Database, Archive, ArchiveRestore, Activity, Trash2, UsersRound, FolderOpen, Scan, SquarePen, Search } from 'lucide-react';
import { Head, Save, Shelf, useForm, toggle } from '../../shared/studio-primitives';
import { api, run, notice, by, matches, Avatar, Icon, Pick, Pop, Clip, Tabs, SearchBox, Modal, Empty, useApp, useGet } from '../../shared/core';
import { LevelTrail } from '../../shared/LevelTrail';
import {UsageTrend} from './UsageTrend'
import { SystemsMachineList, SystemsMobileBackButton, getPanoramaMachines, getDisplayInfo, machineReachabilityLabel } from '../../shared/panorama-widgets'
import semver from 'semver'

function selectVisibleBrandInstallations(installs,pref,bound,selected){
 const version=r=>semver.valid(r.version,true)||semver.coerce(r.version)?.version||'0.0.0'
 const latest=installs.reduce((a,b)=>semver.gt(version(b),version(a))?b:a)
 return installs.filter(r=>r===latest||r.runtimeId===pref||bound.has(r.runtimeId)||r.runtimeId===selected)
   .sort((a,b)=>semver.rcompare(version(a),version(b)))
}

function RuntimeSwitch({kinds,preferred,versions,curKind,updates,src,onSwitch}:any){
 const [query,setQuery]=useState('')
 const list=kinds.filter((k:string)=>matches(query,preferred(k)?.brand?.name,k))
 return <Pop width={320} button={<button type="button" className="pick runtimeSwitch" aria-label="切换运行时" title="切换运行时"><span className="cut">切换运行时</span><ChevronsUpDown aria-hidden="true"/></button>}>
 {close=><div className="runtimeSwitchBox">
   <div className="runtimeSwitchHead"><b>此机运行时总览</b><div className="search line"><Search aria-hidden="true"/><input aria-label="搜索运行时" placeholder="搜索运行时" value={query} onChange={e=>setQuery(e.target.value)}/></div></div>
   {list.map((k:string)=>{const x=preferred(k);return <button key={k} type="button" role="option" aria-selected={k===curKind} className="runtimeSwitchRow" onClick={()=>{close();onSwitch(k)}}>
    <img src={src(x)} alt=""/>
    <span className="grow cut"><b>{x.brand.name}</b><small>{x.version}</small></span>
    {updates.item(x.runtimeId)?.updateAvailable&&<small className="brandUpdate">可更新</small>}
    {k===curKind&&<Check className="switchCheck" aria-hidden="true"/>}
   </button>})}
   {!list.length&&<Empty>没有匹配的运行时</Empty>}
 </div>}
 </Pop>
}

let pendingRuntimeDiagnosticsTab:string|null=null

export function Runtime() {
  const app=useApp()
  const nav=app.nav as any
  const viewSnap=app.navFrame?.entryId&&nav?.snapshot?nav.snapshot(app.navFrame.entryId)??{}:{}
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
    [q, Q] = useState<string>(()=>typeof viewSnap.search?.runtimes==='string'?viewSnap.search.runtimes:''),
    [filter, F] = useState<string>(()=>typeof viewSnap.filters?.runtimeFilter==='string'?viewSnap.filters.runtimeFilter:'全部版本');
  useEffect(()=>{nav?.patchSnapshot?.({search:{runtimes:q},filters:{runtimeFilter:filter}})},[q,filter]);
  const openRoleCreator=(preset:any)=>{if(typeof app.openRoleCreator==='function')app.openRoleCreator(preset)}
  const federated=Boolean(federation?.isFederated)
  const panoMachines=federated?getPanoramaMachines(federation):[]
  const activeMachineId=federation?.activeScopeMachineId||federation?.selfMachine?.machineId||''
  const activePanoMachine=panoMachines.find(m=>m.machineId===activeMachineId)||null
  const activeMachineInfo=getDisplayInfo(federation,activeMachineId,activePanoMachine?.label)
  const kinds = [...new Set<string>(rt.map(r => r.kind))],
    cur = by(rt, 'runtimeId', key),
    invalidKey = Boolean(key && key !== 'runtimes' && !cur),
    kind = cur?.kind||'all'
  const currentMachineId = federation?.activeMachineId ?? null
  const overviewLayer = 'overview'
  const goRuntimeOverview = (fromShelf = false) => {
    if (fromShelf && app.navFrame?.path === 'runtimes' && app.navFrame?.layer === overviewLayer) {
      nav?.patchSnapshot?.({ mobileShelfOpen: false });
      app.mob?.(false);
      return;
    }
    const target: any = {
      path: 'runtimes',
      section: 'runtimes',
      layer: overviewLayer,
      machineId: currentMachineId,
      ...(fromShelf ? { snapshot: { mobileShelfOpen: false } } : {})
    };
    if (nav) nav.up(target);
    else go('runtimes');
  };
  const goRuntimeDetail=(runtimeId:string)=>{
    const target={path:'runtimes/'+runtimeId,section:'runtimes',layer:'object',machineId:currentMachineId}
    if(nav)nav.enter(target)
    else go('runtimes/'+runtimeId)
  }
  const replaceRuntimeDetail=(runtimeId:string)=>{
    const target={path:'runtimes/'+runtimeId,section:'runtimes',layer:'object',machineId:currentMachineId}
    if(nav)nav.replace(target)
    else go('runtimes/'+runtimeId)
  }
  const legacyRuntimeOf=(role:any)=>role?.runtimeId ?? (Array.isArray(configs)?by(configs,'runtimeConfigId',role?.runtimeConfigId)?.runtimeId:undefined)
  const activeRoles=roles.filter(role=>!role.archived)
  const bound=new Set(activeRoles.map(role=>legacyRuntimeOf(role)).filter(Boolean))
  const visible=kinds.flatMap(k=>selectVisibleBrandInstallations(rt.filter(r=>r.kind===k),prefs[k],bound,key))
  const versions = k => visible.filter(r => r.kind === k),
    preferred = k => by(visible, 'runtimeId', prefs[k]) || versions(k)[0]
  const updates=useUpdates(visible)
  const prevMachineRef=useRef(activeMachineId)
  useEffect(()=>{
    const prev=prevMachineRef.current
    prevMachineRef.current=activeMachineId
    if(!prev||!activeMachineId||prev===activeMachineId)return
    if(!key)return
    const frame=app.navFrame
    if(frame&&(frame.machineId??null)===currentMachineId&&frame.path==='runtimes/'+key)return
    if(nav)nav.replace({path:'runtimes',section:'runtimes',layer:overviewLayer,machineId:currentMachineId})
    else go('runtimes')
  },[activeMachineId])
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
  const users=k=>activeRoles.filter(role=>versions(k).some(r=>r.runtimeId===legacyRuntimeOf(role)))
  const src=r=>r.brand.icons?.[dark?'dark':'light']||r.brand.icon
  const shortMachine=activeMachineInfo.shortLabel||activeMachineInfo.fullLabel
  const register=()=>pop(<Register/>)
  const sync=()=>run(async()=>{await api('runtimes/sync',{});await refresh();notice('已同步本机运行时')})
  const options=kinds.filter(k=>matches(q,preferred(k).brand.name,k)&&(!filter.startsWith('多')||versions(k).length>1)&&(!filter.startsWith('单')||versions(k).length===1))
  const linked=users(kind)
  const models=auth?.models?.filter(m=>matches(mq,m.displayName,m.providerId,m.modelId))||[]
  const rawIssues=(()=>{
   const seen=new Set<string>()
   const list:any[]=[]
   for(const r of (rt as any[])){
    if(r&&r.installed===false){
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
  <div className="line shelfItem runtimeAll"><button className="grow" aria-pressed={!cur} onClick={()=>goRuntimeOverview(true)}><ChartNoAxesCombined/><b>全部运行时汇总</b></button></div>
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
   <button className="grow" data-nav-key={'runtime:' + x.runtimeId} aria-pressed={kind===k} onClick={()=>goRuntimeDetail(x.runtimeId)}>
   <img src={src(x)}/><span className="grow cut"><b>{x.brand.name}</b><small className="cut">{x.version}{versions(k).length>1?' · '+versions(k).length+' 个版本':''}</small></span>
   {status&&<span className="brandUpdate">{status}</span>}</button></div>
  })}</div></>}</Shelf>
  <main className="studio scroll runtimePage">
  {invalidKey?<>
   <LevelTrail className="runtimeTrail" ariaLabel="运行时路径" back={{label:federated?<><span className="levelBackWide">{shortMachine} · 运行时总览</span><span className="levelBackNarrow">{shortMachine} · 总览</span></>:'全部运行时',ariaLabel:federated?`返回 ${shortMachine} 的运行时总览`:'返回全部运行时',onClick:()=>goRuntimeOverview(false)}} current={String(key)}/>
   <Empty>此机器未找到该运行时</Empty>
  </>:!cur?(federated?<>
   <LevelTrail as="div" className="runtimeTrail fedSystemsDetailHead line wrap" ariaLabel="运行时路径" back={{label:'返回机器列表',ariaLabel:'返回机器列表',className:'fedMobileBackBtn',onClick:()=>app.mob?.(true)}} current={<>{activeMachineInfo.fullLabel} · 运行时总览</>} endSlot={<span className="fedRuntimeReach">{machineReachabilityLabel(activePanoMachine)}</span>}/>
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
    return <button type="button" key={k} data-nav-key={'runtime-brand:' + x.runtimeId} className="fedRuntimeBrandRow" onClick={()=>goRuntimeDetail(x.runtimeId)}>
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
  <LevelTrail className="runtimeTrail" ariaLabel="运行时路径" back={{label:federated?<><span className="levelBackWide">{shortMachine} · 运行时总览</span><span className="levelBackNarrow">{shortMachine} · 总览</span></>:'全部运行时',ariaLabel:federated?`返回 ${shortMachine} 的运行时总览`:'返回全部运行时',onClick:()=>goRuntimeOverview(false)}} current={cur.brand.name} endSlot={federated?<RuntimeSwitch kinds={kinds} preferred={preferred} versions={versions} curKind={kind} updates={updates} src={src} onSwitch={(k:string)=>{const target=preferred(k);if(target)replaceRuntimeDetail(target.runtimeId)}}/>:undefined}/>
  <header className="runtimeTitle line wrap">
   <img src={src(cur)} alt=""/>
   <div className="grow">
    <div className="line wrap">
     <h1>{cur.brand.name}</h1>
     <Pick label="安装版本" value={id} on={(v:string)=>replaceRuntimeDetail(v)} options={versions(kind).map(r=>({
       id:r.runtimeId,label:r.version+(preferred(kind)===r?' · 首选':'')+(updates.item(r.runtimeId)?.updateAvailable?' ↑':''),
       hint:r.executablePath
     }))}/>
     {preferred(kind)!==cur&&<Save on={async()=>{await api('runtimes/preferences/'+kind,{runtimeId:id},'PUT');await refresh()}}>设为首选</Save>}
    </div>
    <small className="cut" title={cur.executablePath}>{cur.executablePath}</small>
   </div>
   <div className="line runtimeActions">{updates.button}<button className="primary" onClick={()=>openRoleCreator({runtimeId:id})}><Plus/>新建智能体</button></div>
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
    {!linked.length&&<button onClick={()=>openRoleCreator({runtimeId:id})}><Plus/>使用此 CLI 新建智能体</button>}</section>
    </div></>}
  {tab===1&&<div className="accountPanel">
    <div className="line wrap"><h2 className="grow">本机账号</h2><button onClick={()=>U(tick+1)}><RefreshCw/>检查账号与配额</button><button onClick={()=>go('connections')}>管理凭据</button></div>
    {auth?<>{[['供应商',auth.auth?.providerId],['认证状态',auth.auth?.status==='present'?'已连接':auth.auth?.status],['连接数',auth.auth?.connectionCount],['可用模型',auth.models?.length],['上次检查',new Date(auth.checkedAt).toLocaleString()]].map(([label,v])=><div className="line row" key={label}><small className="grow">{label}</small>{v??'–'}</div>)}</>:<Empty>{authError?.message||'正在检查…'}</Empty>}
  </div>}
  {tab===2&&<><div className="line modelSearch"><SearchBox q={mq} set={M} hint="搜索模型或供应商"/><small>{models.length} 个模型</small></div>
   {!models.length&&<Empty>{authError?.message||(auth?'暂无匹配的模型':'正在读取模型…')}</Empty>}
   {models.map((m,i)=><div key={i} className="line row"><div className="grow">{m.displayName||m.modelId} {m.isDefault&&<small className="plus">默认模型</small>}<small>{m.providerId} · {m.modelId}</small></div>
   <small>{m.efforts?.join(' / ')}</small><Icon i={Plus} label={'使用 '+m.modelId+' 新建智能体'} doIt={()=>openRoleCreator({runtimeId:id,model:{providerId:m.providerId,modelId:m.modelId}})}/></div>)}</>}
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
