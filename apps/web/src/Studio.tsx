import {pixelAvatars,askConfirm,ModalFoot,Alert} from './core'
import {contextMenu,RowMenu} from './ContextMenu'
import {Shelf} from './Navigation'
import { useState, useEffect, useRef } from 'react';
import { Plus, ChevronRight, RefreshCw, ArrowLeft, Archive, ArchiveRestore, Trash2, Copy, SquarePen, MessageSquare, Scan, Blocks, SlidersHorizontal, Check, File, UsersRound, ShieldCheck } from 'lucide-react';
import { useApp, useGet, api, by, id, Pop, active, notice, run, matches, Avatar, SearchBox, Pick, Menu, Modal, Tabs, Icon, Field, Empty, modes } from './core';
import { Rich } from './Stream';
import { Runtime, Connections } from './Systems';
import { SkillUpdateReceipts, SkillUpdatesBand, useSkillUpdates } from './SkillUpdates';
import { ROLE_PRESETS, type RolePreset } from './rolePresets';
import { fetchEphemeralRoles, type EphemeralRoleRecord } from './task-space/shared';
import { stringify } from 'yaml';
import {
  MachineRangeFilter,
  AssetInstanceBar,
  AssetDistributionBadge,
  assetMatchesRange,
  buildSyntheticAssetForLocalItem,
  findAssetForObject,
  isMachineInRange
} from './federation/PanoramaWidgets';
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
const trim = (x, ks) => Object.fromEntries(ks.split(' ').filter(k => x[k] !== undefined).map(k => [k, x[k]]));
export const roleBody = x => trim(x, 'name description instructions avatar runtimeConfigId resources permissionMode studioAuthority');

export const toggle = (xs, x) => xs.includes(x) ? xs.filter(i => i !== x) : [...xs, x];
export function useForm(initial: any) {
  const [x, S] = useState<any>(initial);
  function patch(obj) {
    S(v => ({
      ...v,
      ...obj
    }));
  }
  function field(k, label, props = {}) {
    return <Field label={label} value={x[k]} on={v => patch({
      [k]: v
    })} {...props} />;
  }
  return {
    x,
    patch,
    field
  };
}
export function Studio(){
 const app=useApp()
 if(app.section==='runtimes')return <Runtime/>
 if(app.section==='connections')return <Connections/>
 return <Library skill={app.section==='skills'}/>
}
// Persists across `<Studio key={path} />` remounts while invalidating when `fetch` (e.g. test stubs) or role/pulse stamp changes.
let ephemeralCache:{
 fetchRef:typeof globalThis.fetch
 stamp:string
 items:readonly EphemeralRoleRecord[]
 showEphemeral:boolean
}|null=null

function Library({skill}){
 const {roles,res,configs,key,section,go,pop,refresh,fresh,rt,seed,pulse,federation}=useApp()
 const fed=federation
 const federated=Boolean(fed?.isFederated)
 const assetKind:'role'|'skill'=skill?'skill':'role'
 const assetSection=skill?'skills':'roles'
 const panoAssets:any[]=skill?(fed?.panorama?.skillAssets??[]):(fed?.panorama?.roleAssets??[])
 const activeScopeId=fed?.activeScopeMachineId||fed?.selfMachine?.machineId||''
 const [formDirty,setFormDirty]=useState(false)
 useEffect(()=>{setFormDirty(false)},[key,skill])
 const title=skill?'技能':'智能体',pk=skill?'resourceId':'roleId'
 const items=skill?res.filter(x=>x.kind==='skill'):roles
 const currentFetch=globalThis.fetch
 const stamp=skill?'':`${activeScopeId}:${pulse ?? ''}:${roles.map((r:any)=>`${r.roleId}:${r.revision ?? ''}`).join(',')}`
 const sameFetch=Boolean(ephemeralCache&&ephemeralCache.fetchRef===currentFetch)
 const cacheHit=Boolean(!skill&&sameFetch&&ephemeralCache&&ephemeralCache.stamp===stamp)
 const [ephemeralItems,setEphemeralItems]=useState<readonly EphemeralRoleRecord[]>(()=>cacheHit&&ephemeralCache?ephemeralCache.items:[])
 const [showEphemeral,setShowEphemeral]=useState(()=>Boolean(!skill&&sameFetch&&ephemeralCache?.showEphemeral))
 const [toggleOverride,setToggleOverride]=useState<boolean|null>(null)
 const scopeRef=useRef(activeScopeId)
 scopeRef.current=activeScopeId
 useEffect(()=>{
  setToggleOverride(null)
 },[key,skill])
 useEffect(()=>{
  if(skill){setEphemeralItems([]);return}
  if(!sameFetch){setShowEphemeral(false);setToggleOverride(null)}
  if(cacheHit&&ephemeralCache){setEphemeralItems(ephemeralCache.items);return}
  let live=true
  const fetchScope=activeScopeId
  fetchEphemeralRoles().then(list=>{
   if(!live||globalThis.fetch!==currentFetch||scopeRef.current!==fetchScope)return
   const prevShow=ephemeralCache?.fetchRef===currentFetch?ephemeralCache.showEphemeral:false
   ephemeralCache={fetchRef:currentFetch,stamp,items:list,showEphemeral:prevShow}
   setEphemeralItems(list)
  })
  return()=>{live=false}
 },[skill,stamp,currentFetch,sameFetch,cacheHit,activeScopeId])
 const ephemeralMap=new Map(ephemeralItems.map(e=>[e.roleId,e]))
 const isEphemeral=(x:any)=>!skill&&ephemeralMap.has(x.roleId)
 const ephemeralCount=skill?0:federated?panoAssets.filter((a:any)=>a.ephemeral).length:roles.filter(r=>ephemeralMap.has(r.roleId)).length
 const selectedIsEphemeral=Boolean(!skill&&key&&ephemeralMap.has(key))
 const effectiveShowEphemeral=toggleOverride!==null?toggleOverride:(showEphemeral||selectedIsEphemeral)
 const toggleShowEphemeral=()=>{
  const next=!effectiveShowEphemeral
  setShowEphemeral(next)
  setToggleOverride(next)
  if(ephemeralCache&&ephemeralCache.fetchRef===currentFetch){
   ephemeralCache={...ephemeralCache,showEphemeral:next}
  }else{
   // Persist the toggle even before the first fetch resolves (stamp sentinel avoids cacheHit trap).
   ephemeralCache={fetchRef:currentFetch,stamp:'',items:ephemeralItems,showEphemeral:next}
  }
 }
 const visiblePool=skill||effectiveShowEphemeral?items:items.filter(x=>!isEphemeral(x))
 const keyMissing=Boolean(federated&&key&&!by(items,pk,key))
 const item=keyMissing?null:(by(items,pk,key)||visiblePool.find(active))
 const itemEphemeral=item&&isEphemeral(item)?ephemeralMap.get(item.roleId):undefined
 const [tab,T]=useState(+!!item?.archived),[q,Q]=useState(''),[selected,S]=useState<any[]>([])
 const visible=visiblePool.filter(x=>+x.archived===tab&&matches(q,x.name,x.description,x.configuration?.sources))
 const resolveCurrentAsset=()=>{
  if(!federated)return null
  const found=findAssetForObject(fed,assetKind,activeScopeId,key)
  if(found)return found
  if(!item)return null
  return panoAssets.find((a:any)=>skill?(a.skillSlug===item.configuration?.slug||a.name===item.name):a.name===item.name)??null
 }
 const currentAsset:any=resolveCurrentAsset()
 const syntheticAsset:any=federated&&!currentAsset&&item
  ?buildSyntheticAssetForLocalItem(fed,assetKind,activeScopeId,item)
  :null
 const effectiveAsset=currentAsset||syntheticAsset
 const quickAssetFilter=Boolean(fed?.rangeFilters?.[assetSection]?.quickActive)
 const matchesAssetTab=(asset:any,archivedTab:boolean)=>
  Array.isArray(asset.instances)&&asset.instances.some((inst:any)=>Boolean(inst.archived)===archivedTab)
 const assetMatchesShelfTab=(asset:any,archivedTab:boolean)=>{
  if(!matchesAssetTab(asset,archivedTab))return false
  if(!effectiveShowEphemeral&&asset.ephemeral)return false
  return true
 }
 const panoVisible=federated?panoAssets.filter((asset:any)=>{
  if(!assetMatchesShelfTab(asset,Boolean(tab)))return false
  if(!matches(q,asset.name,asset.description,asset.skillSlug,asset.instances?.map((i:any)=>i.name).join(' ')))return false
  return assetMatchesRange(fed,assetSection,asset,quickAssetFilter)
 }):[]
 const panoActiveTabCount=federated?panoAssets.filter((asset:any)=>assetMatchesShelfTab(asset,false)).length:0
 const panoArchivedTabCount=federated?panoAssets.filter((asset:any)=>assetMatchesShelfTab(asset,true)).length:0
 const outOfRangeAsset=Boolean(federated&&activeScopeId&&!isMachineInRange(fed,assetSection,activeScopeId))
 const openLogicalAsset=(asset:any)=>{
  const allInstances:any[]=Array.isArray(asset.instances)?asset.instances:[]
  if(!allInstances.length)return
  // Prefer a tab-matching instance on an online machine; snapshots remain a fallback only.
  const tabInstances=allInstances.filter(inst=>Boolean(inst.archived)===Boolean(tab))
  const instances=tabInstances.length?tabInstances:allInstances
  const machineList=((fed?.panorama?.machines?.length?fed.panorama.machines:fed?.machines??[]) as any[])
  const machineMap=new Map<string,any>(
   machineList.map((m:any)=>[String(m.machineId),m] as [string,any])
  )
  const isOnlineInst=(inst:any)=>{
   const machine=machineMap.get(inst.machineId)
   return machine?Boolean(machine.online):!inst.isSnapshot
  }
  const activeInstance=instances.find(inst=>inst.machineId===activeScopeId&&isOnlineInst(inst))
  const onlineInstance=instances.find(isOnlineInst)
  const fallbackInstance=instances.find(inst=>!inst.isSnapshot)||instances[0]
  const target=activeInstance||onlineInstance||fallbackInstance
  const targetId=skill?target.resourceId:target.roleId
  if(!targetId)return
  if(target.machineId===activeScopeId){
   go(assetSection+'/'+targetId)
   return
  }
  if(fed?.openScopedTarget){
   fed.openScopedTarget(target.machineId,assetSection+'/'+targetId)
  }else{
   fed?.selectMachine?.(target.machineId)
   go(assetSection+'/'+targetId)
  }
 }
 const promoteEphemeral=async(role:any)=>{
  const info=ephemeralMap.get(role.roleId)
  await api('task-space/agent-pool/promote-role',{roleId:role.roleId,...(info?.projectKey?{project:info.projectKey}:{})})
  const baseItems=ephemeralCache?.fetchRef===currentFetch?ephemeralCache.items:ephemeralItems
  const next=baseItems.filter(e=>e.roleId!==role.roleId)
  if(globalThis.fetch===currentFetch){
   ephemeralCache={fetchRef:currentFetch,stamp,items:next,showEphemeral:ephemeralCache?.fetchRef===currentFetch?ephemeralCache.showEphemeral:effectiveShowEphemeral}
  }
  setEphemeralItems(next)
  await refresh()
  notice(`已将「${role.name}」转为常驻智能体`)
 }
 const edit=(copy?)=>pop(skill?<NewSkill/>:<Editor copy={copy}/>)
 const assign=xs=>pop(<Assign xs={xs}/>)
 const archive=async(item)=>{
   if(!item||!await askConfirm({title:'归档'+title+'「'+item.name+'」？',description:'归档后可在筛选器的「已归档」中随时查看。',action:'归档'}))return
   await api((skill?'resources':'roles')+'/'+item[pk]+'/archive',{expectedRevision:item.revision})
   await refresh();void fed?.reloadPanorama?.();go(section)
 }
 const unarchive=async(item)=>{
   if(!item)return
   await api((skill?'resources':'roles')+'/'+item[pk]+'/unarchive',{expectedRevision:item.revision})
   await refresh();void fed?.reloadPanorama?.()
 }
 const removeForever=async(item)=>{
   if(!item||!await askConfirm({title:'永久删除'+title+'「'+item.name+'」？',description:'永久删除后无法恢复，相关配置与文件将被移除。',tone:'danger',action:'永久删除'}))return
   await api((skill?'resources':'roles')+'/'+item[pk],undefined,'DELETE')
   await refresh();void fed?.reloadPanorama?.()
   if(key===item[pk])go(section)
 }
 const next=skill?roles.filter(r=>active(r)&&by(r.resources,'resourceId',item?.resourceId)):[]
 const skillUpdates=useSkillUpdates(items,skill)
 const openScanSkills=()=>pop(<ScanSkills onImported={()=>{void skillUpdates.refreshNow(false)}}/>)
 const otherSkillJobs=skill?skillUpdates.jobs.filter(j=>!item||j.resourceId!==item.resourceId):[]
 return <><Shelf title={skill?'技能库':'智能体'} action={<>
 {skill&&<Icon i={Scan} label="从本机导入技能" doIt={openScanSkills}/>}
 <Icon i={Plus} label={'新建'+title} doIt={()=>edit()}/></>}>
 {skill&&skillUpdates.batch&&<div className="shelfBatch">{skillUpdates.batch}</div>}
 <MachineRangeFilter section={assetSection}/>
 <SearchBox q={q} set={Q} hint={'搜索'+title}/>
 <Tabs items={[(skill?'当前':'使用中')+' '+(federated?panoActiveTabCount:visiblePool.filter(active).length),'已归档 '+(federated?panoArchivedTabCount:visiblePool.filter(x=>x.archived).length)]} value={tab} on={v=>{T(v);S([])}}/>
 {!skill&&ephemeralCount>0&&<button type="button" className="ephemeralToggleBtn" aria-pressed={effectiveShowEphemeral} onClick={toggleShowEphemeral}>显示临时补位角色 ({ephemeralCount})</button>}
 <div className="scroll grow shelfList">
 {federated?panoVisible.map((asset:any)=>{
  const selectedAsset=Boolean(effectiveAsset&&effectiveAsset.assetKey===asset.assetKey)
  const subtitle=asset.description||(skill?`${asset.instances?.length||0} 个实例`:`${asset.installedCount||0}/${asset.applicableCount||0} 台已安装`)
  return <div className="line shelfItem fedAssetRow" key={asset.assetKey} data-asset-kind={assetKind} data-asset-key={asset.assetKey}>
   <button type="button" className="grow fedAssetRowBtn" aria-pressed={selectedAsset} aria-label={`${asset.name}，${asset.installedCount||0}/${asset.applicableCount||0} 台已安装`} onClick={()=>openLogicalAsset(asset)}>
    {skill?<Blocks/>:<Avatar role={{name:asset.name,avatar:asset.avatar}}/>}
    <span className="grow cut"><b className="cut">{asset.name}</b><small className="cut">{subtitle}</small></span>
    <AssetDistributionBadge asset={asset} kind={assetKind}/>
   </button>
  </div>
 }):visible.map(x=>{
  const cfg=by(configs,'runtimeConfigId',x.runtimeConfigId),r=by(rt,'runtimeId',cfg?.runtimeId)
  const route=section+'/'+x[pk]
  const useSkill=()=>{
   const available=roles.filter(r=>active(r)&&by(r.resources,'resourceId',x.resourceId))
   if(!available.length){notice('请先将技能分配给智能体');assign([x]);return}
   const start=r=>fresh(r.roleId,undefined,{text:'/'+x.name+' '})
   if(available.length===1)start(available[0])
   else pop(<Modal title="选择使用技能的智能体" close={()=>pop(null)}><div className="choiceList">{available.map(r=><button className="choiceRow" key={r.roleId} onClick={()=>start(r)}><RoleSummary role={r}/><ChevronRight/></button>)}</div></Modal>)
  }
  const options=tab?[
    [File,'查看详情',()=>go(route)],
    [ArchiveRestore,'恢复',()=>unarchive(x)],
    [Trash2,'永久删除',()=>removeForever(x),'danger']
  ]:[
    [MessageSquare,skill?'新建对话使用':'用此智能体新建对话',skill?useSkill:()=>fresh(x.roleId)],
    [SquarePen,skill?'编辑技能':'编辑智能体',()=>go(route,{editing:true})],
    skill?[UsersRound,'启用 / 停用 · 分配给智能体',()=>assign([x])]:[Copy,'复制智能体',()=>edit(x)],
    [Archive,'归档'+title,()=>archive(x),'danger']
  ]
  const menu=contextMenu(options)
  const skillStatus=skill&&!x.archived
   ?skillUpdates.busy(x.resourceId)
    ?skillUpdates.jobs.some(j=>j.resourceId===x.resourceId&&j.status==='running')?'正在更新…':'排队中…'
    :skillUpdates.item(x.resourceId)?.updateAvailable?'可更新':''
   :''
  return <div className="line shelfItem" key={x[pk]} {...menu}>
  {skill&&!tab&&<input type="checkbox" aria-label={'选择 '+x.name} checked={selected.includes(x)} onChange={()=>S(toggle(selected,x))}/>}
  <button className="grow" aria-pressed={x===item} onClick={()=>go(section+'/'+x[pk])}>
  {skill?<Blocks/>:<Avatar role={x}/>}<span className="grow cut"><b>{x.name}</b><small className="cut">{isEphemeral(x)?'临时补位 · '+(ephemeralMap.get(x.roleId)?.demandTitle||ephemeralMap.get(x.roleId)?.demandId):skill?(x.configuration?.sources?.join(' · ')||'本地创建')+' · '+(x.package?.files.length||0)+' 个文件':(r?.brand.name||'未关联')+' · '+(x.model?.modelId||cfg?.model?.modelId||'默认模型')}</small></span>
  {skill&&skillStatus&&<span className="brandUpdate">{skillStatus}</span>}
  {!skill&&!isEphemeral(x)&&<i className={'health '+(x.runnable?'ready':'')} title={x.runnable?'就绪':'待配置'}/>}</button>
  {isEphemeral(x)&&<button type="button" className="border compactBtn promoteRoleBtn" onClick={()=>run(()=>promoteEphemeral(x))}>转为常驻</button>}
  <RowMenu options={options} label={'更多操作：' + x.name} />
  </div>
 })}
 {federated?(panoVisible.length===0&&<Empty>暂无匹配的{title}</Empty>):(!visible.length&&<Empty>暂无匹配的{title}</Empty>)}</div>
 {!!selected.length&&<button className="primary" onClick={()=>assign(selected)}><UsersRound/>批量分配 · {selected.length}</button>}
 </Shelf>
 <main className="studio scroll">
 {federated&&outOfRangeAsset&&<div className="fedOutOfRange line" role="status"><span className="grow">当前实例不在筛选内</span><button type="button" className="border" onClick={()=>fed?.locateMachineInFilter(assetSection,activeScopeId)}>定位</button></div>}
 {federated&&effectiveAsset&&!keyMissing&&<AssetInstanceBar kind={assetKind} asset={effectiveAsset} currentObjectId={item?.[pk]} dirty={formDirty}/>}
 {federated&&keyMissing?<Empty>该机器暂无此实例</Empty>:item?<><Head title={<span className="line wrap">{skill?<Blocks/>:<Avatar role={item}/>} {item.name}{!skill&&item.studioAuthority&&<small className="chip subtopicChip"><ShieldCheck style={{width:13,height:13}}/>总管权限</small>}{itemEphemeral&&<small className="chip ephemeralChip">临时补位</small>}</span>} sub={itemEphemeral?`临时补位 · 所属需求：${itemEphemeral.demandTitle||itemEphemeral.demandId}${item.archived?'（已归档）':''}`:item.archived?'已归档':skill?(item.configuration?.sources?.join(' · ')||'本地创建')+' · '+next.length+' 个智能体使用':item.runnable?'就绪':'待配置'}>
 {itemEphemeral&&<button type="button" className="border promoteRoleBtn" onClick={()=>run(()=>promoteEphemeral(item))}>转为常驻智能体</button>}
 {skill&&<button type="button" className="border" onClick={openScanSkills}><Scan/>从本机导入</button>}
 {skill&&skillUpdates.button}
 {skill&&skillUpdates.batch}
 {!item.archived&&(skill?<button type="button" className="primary" onClick={()=>assign([item])}><UsersRound/>分配给智能体</button>:<button type="button" className="primary" onClick={()=>fresh(item.roleId)}><MessageSquare/>开始对话</button>)}
 {!item.archived
  ?<button type="button" className="border" onClick={()=>run(()=>archive(item))}><Archive/>归档</button>
  :<><button type="button" className="border" onClick={()=>run(()=>unarchive(item))}><ArchiveRestore/>恢复</button><button type="button" className="border" onClick={()=>run(()=>removeForever(item))}><Trash2/>永久删除</button></>}

 </Head>
 {skill&&skillUpdates.errors.batch&&<p role="alert" className="minus skillBatchError">{skillUpdates.errors.batch}</p>}
 {skill&&!item.archived&&<SkillUpdatesBand updates={skillUpdates} id={item.resourceId}/>}
 {skill&&otherSkillJobs.length>0&&<SkillUpdateReceipts jobs={otherSkillJobs}/>}
 {skill?<SkillDetail item={item} key={item.resourceId+':'+!!seed.editing} users={next} onDirtyChange={setFormDirty}/>:<Editor key={item.roleId+item.revision} item={item} onDirtyChange={setFormDirty}/>}</>:skill?<Empty><div className="skillEmpty"><p>尚未导入任何技能。可一键扫描并导入本机已安装的技能，或新建自定义技能。</p><div className="line wrap skillEmptyActions"><button type="button" className="primary" onClick={openScanSkills}><Scan/>从本机导入技能</button><button type="button" className="border" onClick={()=>edit()}><Plus/>新建技能</button></div></div></Empty>:<Empty><button onClick={()=>edit()}><Plus/>新建{title}</button></Empty>}
 </main></>
}
export function Editor({

  item,
  copy,
  preset,
  onDirtyChange
}: any) {
  const {
      go, chats, prefs,
      rt,
      configs,
      res,
      close,
      refresh,
      fresh,
      keys
    } = useApp(),
    initial = item || copy || {},
    original=by(configs,'runtimeConfigId',initial.runtimeConfigId),
    [tick,U]=useState(0),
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
    runtimeId: original?.runtimeId||prefs[rt[0]?.kind]||rt[0]?.runtimeId,
    authSource:original?.authSource??(original?undefined:'native_current'),
    credentialIds:original?.credentialIds||[],
    model:initial.model||original?.model,
    thinking:initial.thinking||original?.thinking,
    studioAuthority:Boolean(initial.studioAuthority),
    ...preset,
    name: copy ? copy.name + ' 副本' : initial.name || preset?.name
  });
  const cfg=x,
    runtime = by(rt, 'runtimeId', cfg?.runtimeId);
  const initialDirtySnapshotRef=useRef<string|null>(null);
  if(initialDirtySnapshotRef.current===null)initialDirtySnapshotRef.current=JSON.stringify(x);
  useEffect(()=>{
    if(!onDirtyChange)return
    onDirtyChange(JSON.stringify(x)!==initialDirtySnapshotRef.current)
  },[x,onDirtyChange]);
  const auth = useGet(runtime && 'runtimes/' + runtime.runtimeId + '/auth-status',tick).data;
  useEffect(()=>{
    const m=auth?.models?.find(m=>m.isDefault)
    if(!x.model&&m&&(!item||original?.runtimeId!==x.runtimeId))patch({model:trim(m,'providerId modelId')})
  },[auth,x.runtimeId])
  const selected = auth?.models?.find(m=>m.providerId===x.model?.providerId&&m.modelId===x.model?.modelId);
  const choices = res.filter(o => o.kind === (tab === 3 ? 'mcp' : 'skill') && active(o) && matches(q, o.name, o.description) && (!attached || by(x.resources, 'resourceId', o.resourceId)));
  async function save(chat = false) {
    const binding=trim(x,'runtimeId authSource credentialIds model thinking')
    // Keep shared defaults immutable: reuse the binding until a user changes it.
    const unchanged=original&&JSON.stringify(binding)===JSON.stringify(trim({...original,model:initial.model||original.model,thinking:initial.thinking||original.thinking,authSource:original.authSource},'runtimeId authSource credentialIds model thinking'))
    const config=unchanged?original:await api('runtime-configs',{...binding,name:x.name,description:x.description||''})
    const draft={...roleBody(x),runtimeConfigId:config.runtimeConfigId,...(item?{...(!unchanged?{model:null,thinking:null}:{}),permissionMode:x.permissionMode||null}:unchanged?trim(initial,'model thinking'):{})}
    const out=await api(item?'roles/'+item.roleId:'roles',{...draft,expectedRevision:item?.revision},item?'PATCH':'POST')
    await refresh();close();notice('智能体已保存')
    if(chat)fresh(out.roleId);else go('roles/'+out.roleId)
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
        await new Promise(r => setTimeout(r, 1200));
        let v = await api(p + '/' + a.executionId);
        if (v.draft) {
          patch(trim(v.draft, 'name description instructions'));
          return;
        }
        if (v.errorMessage || v.draftParseFailed || ['failed', 'interrupted'].includes(v.state)) throw Error(v.errorMessage || '未生成有效草案');
      }
      throw Error('生成仍在进行');
    } finally {
      G('');
    }
  }
  const changeRuntime=runtimeId=>patch({runtimeId,model:undefined,thinking:undefined,permissionMode:undefined,authSource:'native_current',credentialIds:[]})
  const applyPreset = (p: RolePreset) => {
    setActivePreset(p.id);
    let permissionMode = p.permissionMode;
    if (permissionMode && runtime) {
      const modeOpt = modes(runtime).find((m) => m.id === permissionMode);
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
  const recent=chats.filter(c=>c.roleId===item?.roleId&&c.status!=='archived')
  const form = <>
 {!item && <><Tabs items={['快速创建', 'AI 帮我创建']} value={mode} on={M} />{mode === 0 && !copy && <div className="rolePresetBar"><small>协作职能模板（一键预填）</small><div className="rolePresetList">{ROLE_PRESETS.map(p => <button type="button" key={p.id} className="rolePresetBtn" title={p.description} aria-pressed={activePreset === p.id} onClick={() => applyPreset(p)}><Avatar role={{ avatar: p.avatar, name: p.name }} /><span>{p.name}</span></button>)}</div></div>}{mode === 1 && <><Field multi label="希望智能体完成什么？" value={request} on={R} /><Save disabled={!request} on={build}>生成草案</Save>{generation && <button onClick={() => run(() => api('agent-builder/turns/' + generation + '/interrupt', {
          operationId: id()
        }))}>停止生成</button>}</>}</>}
 <Tabs bar items={['通用与模型','角色指令',...['skill','mcp'].map((k,i)=>(i?'MCP':'技能')+' '+x.resources.filter(v=>by(res,'resourceId',v.resourceId)?.kind===k).length)]} value={tab} on={v => {
      T(v);
      Q('');
      A(0);
    }} />
 {!tab && <>
 <div className="identity line"><Pop width={328} button={<button title="选择头像" aria-label="选择头像"><Avatar role={x}/></button>}>{done=><div className="avatarLibrary">
 <b>魔法赛博角色库</b>
 <div className="pixelGrid">{pixelAvatars.map(([key,label,hint])=>{
   const avatar='pixel:'+key
   return <button key={key} title={hint} aria-pressed={x.avatar===avatar} onClick={()=>{patch({avatar});done()}}>
     <Avatar role={{avatar}}/>{label}
   </button>
 })}</div>
 <b>简约符号</b>
 <div className="avatarGrid">{['⚡','🧠','💡','🧩','🔧','📝','🔍','💻'].map(e=><button key={e} onClick={()=>{patch({avatar:'emoji:'+e+':blue'});done()}}>{e}</button>)}<button onClick={()=>{patch({avatar:item?null:undefined});done()}}>恢复默认</button></div></div>}</Pop>
 <div className="grow">{field('name','名称',{placeholder:'智能体名称'})}</div></div>
 {field('description','职责简介',{multi:true,rows:2})}
 <div className="line sectionLabel"><b className="grow">运行与权限</b><Icon i={RefreshCw} label="重新检查模型" doIt={()=>U(n=>n+1)}/></div>
 <div className="twocol">
 <label>运行环境<Pick label="运行环境" options={rt.filter((r,i)=>rt.findIndex(x=>x.kind===r.kind)===i).map(r=>({id:r.kind,label:r.brand.name}))} value={runtime?.kind} on={kind=>changeRuntime(prefs[kind]||rt.find(r=>r.kind===kind).runtimeId)}/></label>
 <label>已安装版本<Pick label="已安装版本" options={rt.filter(r=>r.kind===runtime?.kind).map(r=>({id:r.runtimeId,label:r.version+(prefs[r.kind]===r.runtimeId?' · 首选':''),hint:r.executablePath}))} value={x.runtimeId} on={changeRuntime}/></label></div>
 <label>模型<Pick label="选择模型" options={[...(auth?.models || []).map(o => ({
            id: o.providerId + '/' + o.modelId,
            label: o.displayName || o.modelId,
            hint: o.providerId,
            m: o
          }))]} value={cfg.model ? cfg.model.providerId + '/' + cfg.model.modelId : ''} on={(_, o) => patch({
            model: o.m?trim(o.m, 'providerId modelId'):undefined,
            thinking: undefined
          })} /></label>
 <div className="twocol"><label>思考强度<Pick label="思考强度" options={['默认', ...(selected?.efforts || [])]} value={x.thinking?.variant || '默认'} on={v => patch({
              thinking: v === '默认' ? undefined : {
                variant: v
              }
            })} /></label>
 <label>默认权限<Pick label="默认权限" options={[{id:'',label:'跟随运行时'},...modes(runtime).filter(m=>!m.disabled)]} value={x.permissionMode||''} on={v=>patch({permissionMode:v||undefined})}/></label></div>
 <label>认证来源<Pick label="认证来源" options={[{
            id: '',
            label: '本机账号'
          }, ...keys.filter(a => a.status === "active"&&a.usage==='model-provider').map(a => ({
            id: a.credentialId,
            label: a.alias
          }))]} value={x.credentialIds?.[0] || ''} on={v => patch({
            credentialIds: v ? [v] : [],
            authSource: v ? 'workbench_credential' : 'native_current'
          })} /></label>
 <label className="line choiceRow" style={{border:'1px solid var(--edge)',borderRadius:8,padding:'10px 12px',cursor:item?.archived?'not-allowed':'pointer',color:'var(--ink)',alignItems:'flex-start',gap:10,opacity:item?.archived?.65:1}}>
   <input type="checkbox" style={{marginTop:2,flex:'none'}} checked={!!x.studioAuthority} disabled={item?.archived} onChange={e=>patch({studioAuthority:e.target.checked})}/>
   <span className="grow"><b style={{display:'block',fontSize:13,fontWeight:550}}>允许管理工作台与编排角色（Manager 全权限）</b><small style={{display:'block',color:'var(--sub)',marginTop:2}}>开启后，该智能体可在顶级会话中通过 CLI 创建、更新或归档角色，并挂载技能与 MCP（受 plan 只读与子任务深度限制保护）。</small></span>
 </label>
 </>}
 {tab === 1 && <><div className="line"><Tabs items={['编辑', '预览']} value={prev} on={V} /><button onClick={() => patch({
          instructions: (x.instructions || '') + '\n## 角色\n' + (x.name || '') + '\n## 目标\n\n## 工作边界\n\n## 交付格式\n'
        })}>插入角色模板</button></div>{prev ? <Rich text={x.instructions} /> : field('instructions', '角色指令', {
        multi: true,
        rows: 12
      })}</>}
 {tab >= 2 && <><div className="line wrap"><SearchBox q={q} set={Q} hint={'搜索'+(tab===2?'技能':'MCP 服务')}/><Tabs items={['全部', '已启用']} value={attached} on={A} /></div><small style={{color:'var(--sub)'}}>按需隔离挂载：智能体运行时仅可见已启用项</small>{choices.map(o => {
        const mounted = by(x.resources, 'resourceId', o.resourceId);
        return <div className="line" key={o.resourceId} style={{gap:6}}><button type="button" className="grow choiceRow" aria-pressed={!!mounted} disabled={item?.archived} onClick={() => patch({
          resources: mounted ? x.resources.filter(r => r !== mounted) : [...x.resources, trim(o, 'resourceId revision')]
        })} style={{justifyContent:'flex-start',textAlign:'left',border:'1px solid '+(mounted?'var(--accent)':'var(--edge)'),background:mounted?'var(--wash)':'var(--panel)',borderRadius:7,padding:'8px 10px'}}>{mounted && <Check style={{flex:'none',color:'var(--accent)'}}/>}<span className="grow cut"><b style={{display:'block',fontSize:13,fontWeight:550}}>{o.name}</b>{o.description&&<small className="cut" style={{display:'block',color:'var(--sub)'}}>{o.description}</small>}</span><small style={{flex:'none',color:mounted?'var(--accent)':'var(--sub)'}}>{mounted?'已启用':'未启用'}</small></button>{item&&<button type="button" title={'查看 '+o.name} aria-label={'查看 '+o.name} onClick={() => go(tab === 2 ? 'skills/' + o.resourceId : 'connections')}><ChevronRight /></button>}</div>;
      })}{!choices.length&&<Empty>{attached?'暂未启用任何'+(tab===2?'技能':'MCP 服务'):'暂无匹配的'+(tab===2?'技能':'MCP 服务')}</Empty>}<div className="line wrap"><button type="button" onClick={() => go(tab === 2 ? 'skills' : 'connections')}>管理{tab === 2 ? '技能' : 'MCP 服务'}<ChevronRight /></button>{tab === 2 && !item?.archived && <button type="button" className="border" onClick={() => setScanOpen(true)}><Scan />从本机导入技能</button>}</div></>}
 <footer className={item?"line wrap":"modalFoot"}><div className="grow" />{!item && <button onClick={close}>取消</button>}<Save disabled={!x.name?.trim()||!runtime||item?.archived} on={() => save()}>{item ? '保存修改' : x.model?'创建':'保存草稿'}</Save>{!item && <Save disabled={!x.name?.trim()||!runtime||!x.model} on={() => save(true)}>创建并开始对话</Save>}</footer></>;
  return <>{item?<div className="roleGrid"><div className="form editor">{form}</div>
 <div className="related"><b>最近对话</b>{recent.slice(0,8).map(c=><button key={c.chatId} onClick={()=>go('chats/'+c.chatId)}><MessageSquare/><span className="cut">{c.title}</span></button>)}
 {!recent.length&&<small>暂无对话</small>}
 <b>已挂载</b>{item.resources.map(v=>by(res,'resourceId',v.resourceId)).filter(Boolean).map(r=><button key={r.resourceId} onClick={()=>go(r.kind==='skill'?'skills/'+r.resourceId:'connections')}><Blocks/>{r.name}</button>)}
 {!item.resources.length&&<small>未挂载资源</small>}</div></div>:<Modal wide title="新建智能体" close={close}>{form}</Modal>}{scanOpen&&<ScanSkills onClose={()=>setScanOpen(false)}/>}</>;
}
function RoleSummary({role}){
 const {configs,rt}=useApp()
 const config=by(configs,'runtimeConfigId',role.runtimeConfigId)
 const runtime=by(rt,'runtimeId',config?.runtimeId)
 return <><Avatar role={role}/><span className="grow cut">{role.name}<small className="cut">{runtime?.brand.name||'未关联'} · {role.model?.modelId||config?.model?.modelId||'默认模型'}</small></span></>
}
function ScanSkills({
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
export function Assign({
  xs
}: any) {
  const {
      roles,
      close,
      refresh
    } = useApp(),
    [sel, S] = useState(() => roles.filter(r => xs.every(x => by(r.resources, 'resourceId', x.resourceId))));
  return <Modal title="分配给智能体" close={close}><div className="choiceList">{roles.filter(active).map(r => <label className="choiceRow" key={r.roleId}><input type="checkbox" checked={sel.includes(r)} onChange={() => S(toggle(sel, r))} /><RoleSummary role={r}/></label>)}</div><ModalFoot close={close} left={<small>已选 {sel.filter(active).length} 个智能体</small>}><Save on={async () => {
      for (const r of roles.filter(active)) {
        let resources = r.resources.filter(v => !by(xs, 'resourceId', v.resourceId));
        if (sel.includes(r)) {if(xs.every(x=>by(r.resources,'resourceId',x.resourceId)?.revision===x.revision))continue;resources.push(...xs.map(x => trim(x, 'resourceId revision')))}else if (!xs.every(x => by(r.resources, 'resourceId', x.resourceId))) continue;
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
async function savePackage(x, files) {
  return api('resources/' + x.resourceId + '/package', {
    expectedRevision: x.revision,
    package: {
      format: 'sidera-skill-v1',
      files
    }
  }, 'PUT');
}
function NewSkill() {
  const {
      field,
      x
    } = useForm({}),
    {
      close,
      refresh,
      go
    } = useApp();
  return <Modal title="新建技能" close={close}>{field('name', '技能名称', {
      placeholder: 'example-skill'
    })}{field('description', '技能说明')}{field('content', '技能指令正文', {
      multi: true,
      rows: 8
    })}<ModalFoot close={close}><Save disabled={!x.name || !x.content || !x.description} on={async () => {
      const a = await api('resources', {
        kind: 'skill',
        name: x.name,
        description: x.description,
        ownership: {
          kind: 'shared'
        },
        configuration: {}
      });
      await savePackage(a, [{
        path: 'SKILL.md',
        encoding: 'utf8',
        content: '---\n' + stringify(trim(x, 'name description')) + '---\n' + x.content
      }]);
      await refresh();
      go('skills/' + a.resourceId);
    }}>创建技能</Save></ModalFoot></Modal>;
}
function SkillDetail({item,users,onDirtyChange}:any){
 const {refresh,go,seed}=useApp()
 const {data,error}=useGet('resources/'+item.resourceId+'/package?revision='+item.revision)
 const [i,I]=useState(0),[edit,E]=useState(0),[files,F]=useState<any[]>([])
 const [baseRevision,B]=useState(item.revision)
 useEffect(()=>{
   if(!data||edit)return
   F(data.files)
   if(seed.editing&&!files.length)E(1)
   B(item.revision)
   I(old=>old<data.files.length?old:0)
 },[data,edit])
 const file=files[i],binary=file?.encoding!=='utf8'
 const dirty=JSON.stringify(files)!==JSON.stringify(data?.files)
 useEffect(()=>{onDirtyChange?.(Boolean(data && edit && dirty))},[data,edit,dirty,onDirtyChange])
 const choose=j=>{I(j)}
 return <div className="roleGrid"><div className="form skillDocument">
 <p>{item.description}</p>
 <div className="line wrap"><div className="grow"><Pick label="浏览技能文件" options={files.map((f,j)=>({id:j,label:f.path}))} value={i} on={choose}/></div>
 {!item.archived&&<Tabs items={['预览','源码编辑']} value={edit} on={async v=>{if(!v&&dirty&&!await askConfirm({title:'放弃未保存的修改？',description:'切换回预览将丢弃当前编辑器中尚未保存的改动。',tone:'danger',action:'放弃修改'}))return;E(v)}}/>}</div>
 {error?<Empty>{error.message}</Empty>:!file?<Empty>正在加载…</Empty>:binary?<Empty>二进制文件</Empty>:edit?<Field label="" multi rows={19} value={file.content} on={content=>F(files.map((f,j)=>j===i?{...f,content}:f))}/>:file.path.endsWith('.md')?<Rich text={file.content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/,'')}/>:<pre>{file.content}</pre>}
 {!!edit&&<footer className="line"><span className="grow"/><Save disabled={!dirty||!files.length||item.archived} on={async()=>{
   await savePackage({...item,revision:baseRevision},files);await refresh();E(0);notice('技能已保存')
 }}>保存文件包</Save></footer>}
 </div><div className="related"><b>文件包 · {item.package?.totalBytes||0} B</b>
 {files.map((f,j)=><button key={f.path} aria-pressed={j===i} title={f.path} onClick={()=>choose(j)}><File/><span className="cut">{f.path}</span></button>)}
 <b>使用此技能</b>{users.map(r=><button key={r.roleId} onClick={()=>go('roles/'+r.roleId)}><Avatar role={r}/>{r.name}</button>)}
 {!users.length&&<small>暂未分配</small>}</div></div>
}
