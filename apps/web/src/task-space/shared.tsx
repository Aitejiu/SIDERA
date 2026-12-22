import {useState} from 'react'
import {api,base,by,date,notice,useApp} from '../core'

export const categories={feature:'功能',maintenance:'维护',bugfix:'缺陷',research:'调研'}
const extraCategoryLabels:Record<string,string>={ui:'界面',ux:'体验',docs:'文档',refactor:'重构',test:'测试',chore:'工程'}
export const categoryLabel=(cat?:string|null):string=>cat?(categories[cat as keyof typeof categories]||extraCategoryLabels[cat]||cat):''
export const states={backlog:'待规划',in_progress:'推进中',done:'已完成',needs_me:'需要我处理'}
export const reasons={question:'待答复',review:'待验收',blocked:'遇到阻塞',manual:'待处理'}
export const branchPolicies={
 isolated_no_merge:'严格分支隔离（不合入主分支）',
 verify_then_merge:'核验通过后合并',
 direct_branch:'当前分支直接推进'
}
export const reviewPolicies={
 none:'免独立审查',
 code_review:'代码白盒审查',
 code_and_ux_review:'代码 + UI 实景双审'
}
export const verificationStatuses={
 unverified:'未核验',
 passed:'已核验通过',
 failed:'核验未通过'
}
export const milestoneStatuses={
 planned:'待规划',
 active:'推进中',
 verified:'已核验',
 locked_pass:'LOCKED_PASS'
}
export const pulseLabel={idle:'空闲',paused_error:'暂停',running:'运行中',queued:'排队',waiting_answer:'待答复'}

export type DemandStatus='inbox'|'active'|'awaiting_plan'|'awaiting_merge'|'blocked'|'archived'
export type DemandNextStepOwner='human'|'manager'|'agent'|'none'
export type AgentRecruitingPolicy='confirm_permanent_allow_ephemeral'|'pool_only'|'allow_permanent'
export type ParticipantActiveState='running'|'waiting_answer'|'idle'|'completed'|'archived'

export const demandStatuses:Record<DemandStatus,string>={
 inbox:'待整理',
 active:'进行中',
 awaiting_plan:'待确认安排',
 awaiting_merge:'待确认合入',
 blocked:'受阻 · 待答复',
 archived:'已完结'
}
export const demandNextStepOwners:Record<DemandNextStepOwner,string>={
 human:'等我决定',
 manager:'Manager 推进',
 agent:'执行角色处理',
 none:'待认领'
}
export const participantStateLabels:Record<ParticipantActiveState,string>={
 running:'运行中',
 waiting_answer:'待答复',
 idle:'空闲',
 completed:'已完成',
 archived:'已归档'
}
export const agentRecruitingPolicies:Record<AgentRecruitingPolicy,{label:string,hint:string,recommended?:boolean}>={
 confirm_permanent_allow_ephemeral:{
  label:'优先复用池内角色 · 临时补位随需求自动归档 · 新增常驻需我确认',
  hint:'推荐默认：允许总管在需求内按需创建最多 3 个临时补位角色；新增常驻角色须经你在需求安排门禁勾选批准。',
  recommended:true
 },
 pool_only:{
  label:'仅限池内现有角色',
  hint:'禁止总管新建任何临时或常驻角色，仅能从本项目允许的智能体池中指派。'
 },
 allow_permanent:{
  label:'允许总管直接新建常驻角色',
  hint:'授权总管在项目任务空间内直接创建新的常驻智能体并加入池中。'
 }
}

export interface ProjectAgentPool{
 readonly mode:'all_active'|'selected'
 readonly allowedRoleIds:readonly string[]
 readonly recruitingPolicy:AgentRecruitingPolicy
 readonly defaultReviewerRoleId:string|null
 readonly defaultVerifierRoleId:string|null
}

export interface AgentPoolMemberView{
 readonly roleId:string
 readonly name:string
 readonly avatar:string|null
 readonly permissionMode:string|null
 readonly studioAuthority:boolean
 readonly archived:boolean
 readonly isEphemeral:boolean
 readonly ephemeralDemandId:string|null
 readonly activeDemandCount:number
}

export interface EphemeralPoolRoleView{
 readonly roleId:string
 readonly name:string
 readonly avatar:string|null
 readonly demandId:string
 readonly demandTitle:string
 readonly archived:boolean
}

export interface ResolvedAgentPool{
 readonly config:ProjectAgentPool
 readonly members:readonly AgentPoolMemberView[]
 readonly ephemeralRoles:readonly EphemeralPoolRoleView[]
 readonly ephemeralRoleIds:ReadonlySet<string>
}

export interface EphemeralRoleRecord{
 readonly roleId:string
 readonly projectKey:string
 readonly demandId:string
 readonly demandTitle:string
 readonly demandStatus:DemandStatus|string
 readonly archived:boolean
}

export interface ProposedRoleSpec{
 readonly draftId:string
 readonly name:string
 readonly preset?:string
 readonly runtimeKind?:string
 readonly model?:string
 readonly thinking?:string
 readonly permissionMode?:string
 readonly avatar?:string
 readonly description?:string
 readonly instructions?:string
}

export interface DemandParticipantSessionView{
 readonly chatId:string
 readonly title:string
 readonly branch:string|null
 readonly archived:boolean
 readonly runState:'idle'|'running'|'queued'|'waiting_answer'|'paused_error'
 readonly updatedAt:string
}

export interface DemandParticipantView{
 readonly roleId:string
 readonly roleName:string
 readonly roleAvatar:string|null
 readonly permissionMode:string|null
 readonly isLead:boolean
 readonly isEphemeral:boolean
 readonly duties:readonly string[]
 readonly activeState:ParticipantActiveState
 readonly assignedTaskCount:number
 readonly completedTaskCount:number
 readonly sessions:readonly DemandParticipantSessionView[]
}

export interface DemandView{
 readonly demandId:string
 readonly projectKey:string
 readonly title:string
 readonly status:DemandStatus
 readonly effectiveStatus:DemandStatus
 readonly nextStepText:string
 readonly nextStepOwner:DemandNextStepOwner
 readonly nextStepUpdatedAt:string
 readonly briefMarkdown:string
 readonly planSummary:string
 readonly mergeSummary:string
 readonly leadRoleId:string|null
 readonly leadRoleName:string|null
 readonly branches:readonly string[]
 readonly worktreePaths:readonly string[]
 readonly allowPaths:readonly string[]
 readonly isolatedExperiment:boolean
 readonly autonomyModeOverride:string|null
 readonly proposedRoles:readonly ProposedRoleSpec[]
 readonly ephemeralRoleIds:readonly string[]
 readonly mergeCommitSha:string|null
 readonly latestCommitSha:string|null
 readonly participants:readonly DemandParticipantView[]
 readonly taskStats:{
  readonly total:number
  readonly completed:number
  readonly inProgress:number
  readonly needsMe:number
  readonly verified:number
 }
 readonly taskIds:readonly string[]
 readonly revision:number
 readonly archivedAt:string|null
 readonly createdAt:string
 readonly updatedAt:string
}

export interface NormalizedDemand extends DemandView{
 readonly sortOrder?:number
 readonly synthetic:boolean
 readonly syntheticNoteId?:string
 readonly syntheticWorkstreamKey?:string
}

export interface DemandCounts{
 readonly active:number
 readonly inbox:number
 readonly archived:number
 readonly needsHuman:number
}

export const DEFAULT_AGENT_POOL:ProjectAgentPool={
 mode:'all_active',
 allowedRoleIds:[],
 recruitingPolicy:'confirm_permanent_allow_ephemeral',
 defaultReviewerRoleId:null,
 defaultVerifierRoleId:null
}

export const options=(map:Record<string,string>)=>Object.entries(map).map(([id,label])=>({id,label}))
export const roleOptions=(app:any)=>(app.roles||[]).filter((r:any)=>!r.archived).map((r:any)=>({id:r.roleId,label:r.name}))
export const chatOptions=(cs:any[])=>(cs||[]).filter((c:any)=>c.status!=='archived').map((c:any)=>({id:c.chatId,label:c.title,hint:c.directory||'日常对话'}))
export const rootOf=(app:any,c:any)=>app.work?.[c.chatId]?.git?.repoRoot||c.directory||''
export const boardPath=(p:string)=>'task-space/board?project='+encodeURIComponent(p)

export const autonomyModes={
 plan_then_merge_gate:'先报安排 · 合入前等我',
 auto_until_merge_gate:'直接放手 · 合入前等我',
 full_local_auto:'全自动合入本地主干'
} as const
export const autonomyModeHints={
 plan_then_merge_gate:'先提交简要步骤与角色安排等确认，通过后自动闭环至合入前停下',
 auto_until_merge_gate:'贴出安排后直接自动推进，验收通过后在合入前停下等确认',
 full_local_auto:'验收全绿后自动合入本地基准分支并归档（绝不擅自 push 远端）'
} as const
export const DEFAULT_AUTONOMY_MODE='plan_then_merge_gate'
export const autonomyModeOptions=()=>Object.entries(autonomyModes).map(([id,label])=>({id,label,hint:autonomyModeHints[id as keyof typeof autonomyModeHints]}))
export const EMPTY_OVERVIEW={summary:'',milestones:[],notes:[],workstreams:[]}

export function isRoleAllowedInPool(
 roleId:string,
 poolConfig?:Partial<ProjectAgentPool>|null,
 space?:any,
 demand?:{readonly ephemeralRoleIds?:readonly string[]}|null
):boolean{
 if(!roleId)return false
 if(!poolConfig||poolConfig.mode!=='selected')return true
 if(space?.managerRoleId&&roleId===space.managerRoleId)return true
 if(demand?.ephemeralRoleIds?.includes(roleId))return true
 return Array.isArray(poolConfig.allowedRoleIds)&&poolConfig.allowedRoleIds.includes(roleId)
}

export function poolRoleOptions(
 app:any,
 poolConfig?:Partial<ProjectAgentPool>|null,
 space?:any,
 demand?:{readonly ephemeralRoleIds?:readonly string[]}|null,
 ephemeralRoleIds?:ReadonlySet<string>
){
 const demandEph=new Set(demand?.ephemeralRoleIds||[])
 return (app.roles||[])
  .filter((r:any)=>{
   if(r.archived)return false
   if(ephemeralRoleIds?.has(r.roleId)&&!demandEph.has(r.roleId)&&!(poolConfig?.allowedRoleIds||[]).includes(r.roleId))return false
   return isRoleAllowedInPool(r.roleId,poolConfig,space,demand)
  })
  .map((r:any)=>({
   id:r.roleId,
   label:r.name,
   hint:demandEph.has(r.roleId)?'本需求临时补位':r.permissionMode==='plan'?'只读规划':undefined
  }))
}

export function formatRelativeTime(iso?:string|null):string{
 if(!iso)return ''
 const ms=Date.parse(iso)
 if(Number.isNaN(ms))return ''
 const diffMin=Math.floor((Date.now()-ms)/60000)
 if(diffMin<1)return '刚刚'
 if(diffMin<60)return `${diffMin} 分钟前`
 const diffHr=Math.floor(diffMin/60)
 if(diffHr<24)return `${diffHr} 小时前`
 if(diffHr<24*7)return `${Math.floor(diffHr/24)} 天前`
 return date(iso)
}

export function lifecycleLaneOf(t:any):'backlog'|'in_progress'|'done'{
 const eff=t.effectiveStatus||t.status
 if(eff!=='needs_me')return eff==='done'?'done':eff==='in_progress'?'in_progress':'backlog'
 if(t.status==='done')return 'done'
 if(t.verificationStatus==='passed'&&t.effectiveNeedsMeReason==='review')return 'done'
 if(t.status==='in_progress')return 'in_progress'
 if(t.status==='needs_me'){
  const r=t.effectiveNeedsMeReason||t.needsMeReason
  if(r==='question'||r==='blocked'||r==='review')return 'in_progress'
  if(t.ownerRoleId||(t.activeChatId&&!t.sessionDetached)||t.progressSummary?.trim())return 'in_progress'
  return 'backlog'
 }
 return 'backlog'
}

export function needsMeLaneBadge(t:any):string|null{
 const eff=t.effectiveStatus||t.status
 if(eff!=='needs_me')return null
 const r=t.effectiveNeedsMeReason||t.needsMeReason
 if(t.status==='done'||(t.verificationStatus==='passed'&&r==='review'))return '待你确认'
 if(r==='question')return '待答复'
 if(r==='blocked')return '阻塞'
 if(r==='review')return '待验收'
 return '待处理'
}

export function readArchivedChatGit(chatId:string){
 try{
  const raw=localStorage.getItem('astra:archived-branch:'+chatId)
  if(!raw)return null
  const parsed=JSON.parse(raw)
  if(!parsed||typeof parsed!=='object')return null
  return {
   branch:typeof parsed.branch==='string'?parsed.branch.trim()||null:null,
   repoRoot:typeof parsed.repoRoot==='string'?parsed.repoRoot||null:null,
   isWorktree:Boolean(parsed.isWorktree)
  }
 }catch{return null}
}

export function findWorkstreamForTask(spaceOrData:any,task:any){
 const list:readonly any[]=spaceOrData?.projectOverview?.workstreams||spaceOrData?.space?.projectOverview?.workstreams||[]
 if(!list.length||!task)return null
 const branch=task.branch?.trim()||null
 const subtopic=task.subtopic?.trim()||null
 const key=branch?'branch:'+branch:subtopic?'subtopic:'+subtopic:null
 if(!key)return null
 return list.find(w=>w.key===key)||(branch?list.find(w=>w.branch===branch):null)||null
}

const stateRank:Record<ParticipantActiveState,number>={
 waiting_answer:0,
 running:1,
 idle:2,
 completed:3,
 archived:4
}

function normalizeParticipantState(raw:any):ParticipantActiveState{
 if(raw==='waiting_answer'||raw==='running'||raw==='idle'||raw==='completed'||raw==='archived')return raw
 return 'idle'
}

function computeParticipantState(
 sessions:readonly DemandParticipantSessionView[],
 assignedTaskCount:number,
 completedTaskCount:number,
 fallback:ParticipantActiveState,
 demandArchived:boolean
):ParticipantActiveState{
 if(demandArchived)return 'archived'
 const live=sessions.filter(s=>!s.archived)
 if(live.some(s=>s.runState==='waiting_answer'))return 'waiting_answer'
 if(live.some(s=>s.runState==='running'||s.runState==='queued'))return 'running'
 if(live.length>0)return 'idle'
 if(sessions.length>0)return 'archived'
 if(assignedTaskCount>0&&completedTaskCount>=assignedTaskCount)return 'completed'
 return fallback
}

export function dedupeDemandParticipants(
 rawList:readonly any[],
 roles:readonly any[]=[],
 opts:{readonly archived?:boolean,readonly ephemeralRoleIds?:ReadonlySet<string>}={}
):DemandParticipantView[]{
 const map=new Map<string,{
  roleId:string
  roleName:string
  roleAvatar:string|null
  permissionMode:string|null
  isLead:boolean
  isEphemeral:boolean
  duties:Set<string>
  fallbackState:ParticipantActiveState
  assignedTaskCount:number
  completedTaskCount:number
  sessions:Map<string,DemandParticipantSessionView>
 }>()

 for(const item of rawList||[]){
  if(!item)continue
  const roleId=String(item.roleId||'').trim()
  if(!roleId)continue
  const role=by(roles as any[],'roleId',roleId)
  let entry=map.get(roleId)
  if(!entry){
   entry={
    roleId,
    roleName:item.roleName||role?.name||'智能体',
    roleAvatar:item.roleAvatar??role?.avatar??null,
    permissionMode:item.permissionMode??role?.permissionMode??null,
    isLead:Boolean(item.isLead),
    isEphemeral:Boolean(item.isEphemeral||opts.ephemeralRoleIds?.has(roleId)),
    duties:new Set<string>(),
    fallbackState:normalizeParticipantState(item.activeState),
    assignedTaskCount:Number(item.assignedTaskCount)||0,
    completedTaskCount:Number(item.completedTaskCount)||0,
    sessions:new Map()
   }
   map.set(roleId,entry)
  }else{
   entry.isLead=entry.isLead||Boolean(item.isLead)
   entry.isEphemeral=entry.isEphemeral||Boolean(item.isEphemeral)
   if((!entry.roleName||entry.roleName==='智能体')&&(item.roleName||role?.name)){
    entry.roleName=item.roleName||role?.name
   }
   if(!entry.roleAvatar&&(item.roleAvatar||role?.avatar))entry.roleAvatar=item.roleAvatar||role?.avatar
   if(!entry.permissionMode&&(item.permissionMode||role?.permissionMode))entry.permissionMode=item.permissionMode||role?.permissionMode
   entry.assignedTaskCount=Math.max(entry.assignedTaskCount,Number(item.assignedTaskCount)||0)
   entry.completedTaskCount=Math.max(entry.completedTaskCount,Number(item.completedTaskCount)||0)
   const incoming=normalizeParticipantState(item.activeState)
   if(stateRank[incoming]<stateRank[entry.fallbackState])entry.fallbackState=incoming
  }

  for(const d of item.duties||[]){
   const clean=String(d||'').trim()
   if(clean)entry.duties.add(clean)
  }
  for(const s of item.sessions||[]){
   if(!s?.chatId)continue
   const prev=entry.sessions.get(s.chatId)
   const next:DemandParticipantSessionView={
    chatId:s.chatId,
    title:s.title||prev?.title||entry.roleName,
    branch:s.branch??prev?.branch??null,
    archived:Boolean(s.archived),
    runState:s.runState||'idle',
    updatedAt:s.updatedAt||prev?.updatedAt||''
   }
   if(!prev||(prev.archived&&!next.archived)||(next.updatedAt>=prev.updatedAt&&prev.archived===next.archived)){
    entry.sessions.set(s.chatId,next)
   }
  }
 }

 return [...map.values()]
  .map(e=>{
   const sessions=[...e.sessions.values()].sort((a,b)=>{
    if(a.archived!==b.archived)return a.archived?1:-1
    const ra=a.runState==='waiting_answer'?0:a.runState==='running'||a.runState==='queued'?1:2
    const rb=b.runState==='waiting_answer'?0:b.runState==='running'||b.runState==='queued'?1:2
    if(ra!==rb)return ra-rb
    return (b.updatedAt||'').localeCompare(a.updatedAt||'')
   })
   return {
    roleId:e.roleId,
    roleName:e.roleName,
    roleAvatar:e.roleAvatar,
    permissionMode:e.permissionMode,
    isLead:e.isLead,
    isEphemeral:e.isEphemeral,
    duties:[...e.duties],
    activeState:computeParticipantState(sessions,e.assignedTaskCount,e.completedTaskCount,e.fallbackState,Boolean(opts.archived)),
    assignedTaskCount:e.assignedTaskCount,
    completedTaskCount:e.completedTaskCount,
    sessions
   }
  })
  .sort((a,b)=>{
   if(a.isLead!==b.isLead)return a.isLead?-1:1
   if(stateRank[a.activeState]!==stateRank[b.activeState])return stateRank[a.activeState]-stateRank[b.activeState]
   return a.roleName.localeCompare(b.roleName)
  })
}

const VALID_DEMAND_STATUSES=new Set<string>(['inbox','active','awaiting_plan','awaiting_merge','blocked','archived'])
const normalizeDemandStatus=(raw:any):DemandStatus=>VALID_DEMAND_STATUSES.has(raw)?raw:'active'
const VALID_OWNERS=new Set<string>(['human','manager','agent','none'])
const normalizeOwner=(raw:any):DemandNextStepOwner=>VALID_OWNERS.has(raw)?raw:'none'
const uniqueStrings=(xs:readonly any[]|undefined)=>[...new Set((xs||[]).map(x=>String(x||'').trim()).filter(Boolean))]

function computeTaskStats(tasks:readonly any[]){
 let completed=0,inProgress=0,needsMe=0,verified=0
 for(const t of tasks){
  const eff=t.effectiveStatus||t.status
  if(eff==='done')completed+=1
  else if(eff==='in_progress')inProgress+=1
  else if(eff==='needs_me')needsMe+=1
  if(t.verificationStatus==='passed')verified+=1
 }
 return {total:tasks.length,completed,inProgress,needsMe,verified}
}

function hasLiveBlockedTask(tasks:readonly any[]):boolean{
 return tasks.some(t=>{
  if(t.archivedAt||t.sessionDetached)return false
  const eff=t.effectiveStatus||t.status
  if(eff!=='needs_me')return false
  const r=t.effectiveNeedsMeReason||t.needsMeReason
  return r==='question'||r==='blocked'
 })
}

const activeStatusRank:Record<DemandStatus,number>={
 awaiting_merge:0,
 awaiting_plan:1,
 blocked:2,
 active:3,
 inbox:4,
 archived:5
}

export function normalizeBoardDemands(app:any,data:any):{demands:NormalizedDemand[],counts:DemandCounts}{
 const roles:readonly any[]=app?.roles||[]
 const chats:readonly any[]=app?.chats||[]
 const allTasks:readonly any[]=data?.tasks||[]
 const projectKey=data?.space?.projectKey||''
 const baseBranch=data?.panorama?.baseBranch||data?.space?.conventions?.baseBranch?.trim()||'main'

 const normalized:NormalizedDemand[]=[]

 if(Array.isArray(data?.demands)){
  for(const d of data.demands){
   const status=normalizeDemandStatus(d.status)
   const explicitIds=uniqueStrings(d.taskIds)
   const boundTasks=explicitIds.length>0
    ?allTasks.filter(t=>explicitIds.includes(t.taskId))
    :allTasks.filter(t=>t.demandId===d.demandId)
   const taskIds=explicitIds.length>0?explicitIds:boundTasks.map(t=>t.taskId)
   const taskStats=d.taskStats&&typeof d.taskStats.total==='number'?d.taskStats:computeTaskStats(boundTasks)
   const effectiveStatus:DemandStatus=status==='archived'
    ?'archived'
    :d.effectiveStatus&&VALID_DEMAND_STATUSES.has(d.effectiveStatus)
     ?d.effectiveStatus
     :status==='active'&&hasLiveBlockedTask(boundTasks)
      ?'blocked'
      :status
   const leadRole=d.leadRoleId?by(roles as any[],'roleId',d.leadRoleId):null
   const ephIds=uniqueStrings(d.ephemeralRoleIds)
   normalized.push({
    demandId:d.demandId,
    projectKey:d.projectKey||projectKey,
    title:d.title||'未命名需求',
    status,
    effectiveStatus,
    nextStepText:d.nextStepText||'',
    nextStepOwner:normalizeOwner(d.nextStepOwner),
    nextStepUpdatedAt:d.nextStepUpdatedAt||d.updatedAt||'',
    briefMarkdown:d.briefMarkdown||'',
    planSummary:d.planSummary||'',
    mergeSummary:d.mergeSummary||'',
    leadRoleId:d.leadRoleId??null,
    leadRoleName:d.leadRoleName||leadRole?.name||null,
    branches:uniqueStrings(d.branches),
    worktreePaths:uniqueStrings(d.worktreePaths),
    allowPaths:uniqueStrings(d.allowPaths),
    isolatedExperiment:Boolean(d.isolatedExperiment),
    autonomyModeOverride:d.autonomyModeOverride??null,
    proposedRoles:Array.isArray(d.proposedRoles)?d.proposedRoles:[],
    ephemeralRoleIds:ephIds,
    mergeCommitSha:d.mergeCommitSha??null,
    latestCommitSha:d.latestCommitSha??d.mergeCommitSha??null,
    participants:dedupeDemandParticipants(d.participants||[],roles,{archived:status==='archived',ephemeralRoleIds:new Set(ephIds)}),
    taskStats,
    taskIds,
    revision:Number(d.revision)||1,
    archivedAt:d.archivedAt??null,
    createdAt:d.createdAt||d.updatedAt||'',
    updatedAt:d.updatedAt||d.createdAt||'',
    sortOrder:typeof d.sortOrder==='number'?d.sortOrder:undefined,
    synthetic:false
   })
  }
 }else{
  // Fallback projection when `data.demands` is omitted in legacy unit mocks.
  // Never extracts `space.blackboardMarkdown` as active project instructions.
  const overview=data?.projectOverview||data?.space?.projectOverview||EMPTY_OVERVIEW
  const workstreams:readonly any[]=Array.isArray(overview.workstreams)?overview.workstreams:[]
  const notes:readonly any[]=Array.isArray(overview.notes)?overview.notes:[]
  const buckets=new Map<string,{
   key:string
   title:string
   status:DemandStatus
   branches:Set<string>
   subtopic:string|null
   worktreePaths:Set<string>
   isolatedExperiment:boolean
   planSummary:string
   mergeSummary:string
   archivedAt:string|null
   updatedAt:string
   createdAt:string
   latestCommitSha:string|null
   latestCommitAt:string
   tasks:any[]
   hasRecord:boolean
   isBaseOnly:boolean
   sessionsByRole:Map<string,DemandParticipantSessionView[]>
  }>()

  const ensureBucket=(key:string,title:string,branch:string|null,subtopic:string|null)=>{
   let b=buckets.get(key)
   if(!b){
    b={
     key,title,status:'active',
     branches:new Set(branch?[branch]:[]),
     subtopic,worktreePaths:new Set(),
     isolatedExperiment:false,planSummary:'',mergeSummary:'',
     archivedAt:null,updatedAt:'',createdAt:'',
     latestCommitSha:null,latestCommitAt:'',
     tasks:[],hasRecord:false,isBaseOnly:branch!==null&&branch===baseBranch,
     sessionsByRole:new Map()
    }
    buckets.set(key,b)
   }else{
    if(branch){b.branches.add(branch);if(branch!==baseBranch)b.isBaseOnly=false}
    if(!b.subtopic&&subtopic)b.subtopic=subtopic
   }
   return b
  }

  for(const ws of workstreams){
   const branch=ws.branch?.trim()||null
   const subtopic=ws.subtopic?.trim()||null
   const key=ws.key||(branch?'branch:'+branch:subtopic?'subtopic:'+subtopic:null)
   if(!key)continue
   const b=ensureBucket(key,ws.title?.trim()||subtopic||branch||key,branch,subtopic)
   b.hasRecord=true
   b.status=ws.gateState==='merged_archived'?'archived':ws.gateState==='awaiting_plan_approval'?'awaiting_plan':ws.gateState==='awaiting_merge_approval'?'awaiting_merge':'active'
   b.isolatedExperiment=Boolean(ws.isolatedExperiment)
   b.planSummary=ws.planSummary||''
   b.mergeSummary=ws.mergeSummary||''
   b.archivedAt=ws.archivedAt??null
   if((ws.updatedAt||'')>b.updatedAt)b.updatedAt=ws.updatedAt||''
   if(!b.createdAt||((ws.updatedAt||'')&&(ws.updatedAt||'')<b.createdAt))b.createdAt=ws.updatedAt||''
  }

  const chatToBucket=new Map<string,any>()
  for(const t of allTasks){
   if(t.archivedAt)continue
   const branch=t.branch?.trim()||null
   const subtopic=t.subtopic?.trim()||null
   const key=branch?'branch:'+branch:subtopic?'subtopic:'+subtopic:t.worktreePath?'worktree:'+base(t.worktreePath):'task:'+t.taskId
   const b=ensureBucket(key,subtopic||branch||t.title||'未命名需求',branch,subtopic)
   b.tasks.push(t)
   if(t.worktreePath)b.worktreePaths.add(t.worktreePath)
   if(t.activeChatId)chatToBucket.set(t.activeChatId,b)
   if((t.updatedAt||'')>b.updatedAt)b.updatedAt=t.updatedAt||''
   if(!b.createdAt||(t.createdAt&&t.createdAt<b.createdAt))b.createdAt=t.createdAt||''
   if(t.commitSha&&(t.updatedAt||'')>=b.latestCommitAt){b.latestCommitSha=t.commitSha;b.latestCommitAt=t.updatedAt||''}
  }

  const worktreeToBucket=new Map<string,any>()
  for(const b of buckets.values()){
   for(const wp of b.worktreePaths)worktreeToBucket.set(wp,b)
  }

  for(const c of chats){
   if(!c.roleId)continue
   const archived=c.status==='archived'
   const liveGit=app?.work?.[c.chatId]?.git
   const savedGit=archived?readArchivedChatGit(c.chatId):null
   const branch=liveGit?.branch?.trim()||savedGit?.branch||null
   const repoRoot=liveGit?.repoRoot||savedGit?.repoRoot||c.directory||''
   const linked=chatToBucket.get(c.chatId)||(c.directory?worktreeToBucket.get(c.directory):undefined)
   if(repoRoot!==projectKey&&!linked)continue
   let target=linked
   if(!target&&branch&&branch!==baseBranch)target=buckets.get('branch:'+branch)
   if(!target)continue
   const list=target.sessionsByRole.get(c.roleId)||[]
   list.push({
    chatId:c.chatId,
    title:c.title||'对话',
    branch,
    archived,
    runState:!archived&&app?.running===c.chatId?'running':(c.runState||'idle'),
    updatedAt:c.updatedAt||''
   })
   target.sessionsByRole.set(c.roleId,list)
  }

  for(const b of buckets.values()){
   const taskStats=computeTaskStats(b.tasks)
   let status=b.status
   if(status==='active'&&!b.hasRecord&&!b.isBaseOnly&&taskStats.total>0&&taskStats.completed===taskStats.total&&taskStats.needsMe===0){
    status='archived'
   }
   const effectiveStatus:DemandStatus=status==='archived'
    ?'archived'
    :status==='active'&&hasLiveBlockedTask(b.tasks)
     ?'blocked'
     :status

   const roleIds=new Set<string>([...b.sessionsByRole.keys()])
   for(const t of b.tasks){if(t.ownerRoleId)roleIds.add(t.ownerRoleId)}
   const rawParticipants=[...roleIds].map(rid=>{
    const assigned=b.tasks.filter(t=>t.ownerRoleId===rid)
    const done=assigned.filter(t=>(t.effectiveStatus||t.status)==='done').length
    return {
     roleId:rid,
     duties:assigned.length>0?[`执行子任务 (${assigned.length})`]:['参与协作'],
     assignedTaskCount:assigned.length,
     completedTaskCount:done,
     sessions:b.sessionsByRole.get(rid)||[]
    }
   })
   const participants=dedupeDemandParticipants(rawParticipants,roles,{archived:status==='archived'})
   normalized.push({
    demandId:'syn:'+b.key,
    projectKey,
    title:b.title,
    status,
    effectiveStatus,
    nextStepText:status==='awaiting_plan'?'等待确认安排':status==='awaiting_merge'?'等待确认合入':effectiveStatus==='blocked'?'存在待答复子任务':'',
    nextStepOwner:effectiveStatus==='awaiting_plan'||effectiveStatus==='awaiting_merge'||effectiveStatus==='blocked'?'human':'none',
    nextStepUpdatedAt:b.updatedAt,
    briefMarkdown:'',
    planSummary:b.planSummary,
    mergeSummary:b.mergeSummary,
    leadRoleId:participants[0]?.roleId??null,
    leadRoleName:participants[0]?.roleName??null,
    branches:[...b.branches],
    worktreePaths:[...b.worktreePaths],
    allowPaths:[],
    isolatedExperiment:b.isolatedExperiment,
    autonomyModeOverride:null,
    proposedRoles:[],
    ephemeralRoleIds:[],
    mergeCommitSha:status==='archived'?b.latestCommitSha:null,
    latestCommitSha:b.latestCommitSha,
    participants,
    taskStats,
    taskIds:b.tasks.map(t=>t.taskId),
    revision:Number(data?.space?.revision)||1,
    archivedAt:b.archivedAt||(status==='archived'?b.updatedAt||null:null),
    createdAt:b.createdAt||b.updatedAt,
    updatedAt:b.updatedAt,
    synthetic:true,
    syntheticWorkstreamKey:b.hasRecord?b.key:undefined
   })
  }

  for(const n of notes){
   if(n.resolved||!n.text?.trim())continue
   const clean=n.text.trim()
   normalized.push({
    demandId:'syn:note:'+(n.id||clean.slice(0,24)),
    projectKey,
    title:clean.slice(0,160),
    status:'inbox',
    effectiveStatus:'inbox',
    nextStepText:'',
    nextStepOwner:'none',
    nextStepUpdatedAt:n.createdAt||'',
    briefMarkdown:clean,
    planSummary:'',
    mergeSummary:'',
    leadRoleId:null,
    leadRoleName:null,
    branches:[],
    worktreePaths:[],
    allowPaths:[],
    isolatedExperiment:false,
    autonomyModeOverride:null,
    proposedRoles:[],
    ephemeralRoleIds:[],
    mergeCommitSha:null,
    latestCommitSha:null,
    participants:[],
    taskStats:{total:0,completed:0,inProgress:0,needsMe:0,verified:0},
    taskIds:[],
    revision:Number(data?.space?.revision)||1,
    archivedAt:null,
    createdAt:n.createdAt||'',
    updatedAt:n.createdAt||'',
    synthetic:true,
    syntheticNoteId:n.id
   })
  }
 }

 // Stable ordering: active demands never jump around on session heartbeats.
 normalized.sort((a,b)=>{
  const ga=a.status==='archived'?2:a.status==='inbox'?1:0
  const gb=b.status==='archived'?2:b.status==='inbox'?1:0
  if(ga!==gb)return ga-gb
  if(ga===2)return (b.archivedAt||b.updatedAt||'').localeCompare(a.archivedAt||a.updatedAt||'')||a.demandId.localeCompare(b.demandId)
  if(ga===1)return (b.createdAt||b.updatedAt||'').localeCompare(a.createdAt||a.updatedAt||'')||a.demandId.localeCompare(b.demandId)
  const ra=activeStatusRank[a.effectiveStatus],rb=activeStatusRank[b.effectiveStatus]
  if(ra!==rb)return ra-rb
  if(a.sortOrder!==undefined&&b.sortOrder!==undefined&&a.sortOrder!==b.sortOrder)return a.sortOrder-b.sortOrder
  return (b.createdAt||'').localeCompare(a.createdAt||'')||a.demandId.localeCompare(b.demandId)
 })

 let active=0,inbox=0,archived=0,needsHuman=0
 for(const d of normalized){
  if(d.status==='archived')archived+=1
  else if(d.status==='inbox')inbox+=1
  else active+=1
  if(d.effectiveStatus==='awaiting_plan'||d.effectiveStatus==='awaiting_merge'||d.effectiveStatus==='blocked')needsHuman+=1
 }

 return {demands:normalized,counts:{active,inbox,archived,needsHuman}}
}

export function resolveAgentPool(app:any,data:any,demands:readonly NormalizedDemand[]):ResolvedAgentPool{
 const roles:readonly any[]=app?.roles||[]
 const rawPool=data?.agentPool
 const rawCfg=rawPool?.config||data?.space?.agentPool||{}
 const config:ProjectAgentPool={
  mode:rawCfg.mode==='selected'?'selected':'all_active',
  allowedRoleIds:uniqueStrings(rawCfg.allowedRoleIds),
  recruitingPolicy:rawCfg.recruitingPolicy==='pool_only'||rawCfg.recruitingPolicy==='allow_permanent'?rawCfg.recruitingPolicy:'confirm_permanent_allow_ephemeral',
  defaultReviewerRoleId:rawCfg.defaultReviewerRoleId??null,
  defaultVerifierRoleId:rawCfg.defaultVerifierRoleId??null
 }

 const ephMap=new Map<string,EphemeralPoolRoleView>()
 if(Array.isArray(rawPool?.ephemeralRoles)){
  for(const er of rawPool.ephemeralRoles){
   if(!er?.roleId)continue
   const role=by(roles as any[],'roleId',er.roleId)
   ephMap.set(er.roleId,{
    roleId:er.roleId,
    name:er.name||role?.name||er.roleId,
    avatar:er.avatar??role?.avatar??null,
    demandId:er.demandId||'',
    demandTitle:er.demandTitle||'',
    archived:Boolean(er.archived)
   })
  }
 }
 for(const d of demands){
  for(const rid of d.ephemeralRoleIds){
   if(ephMap.has(rid))continue
   const role=by(roles as any[],'roleId',rid)
   ephMap.set(rid,{
    roleId:rid,
    name:role?.name||rid,
    avatar:role?.avatar??null,
    demandId:d.demandId,
    demandTitle:d.title,
    archived:Boolean(role?.archived||d.status==='archived')
   })
  }
 }

 const activeLoad=new Map<string,number>()
 for(const d of demands){
  if(d.status==='archived'||d.status==='inbox')continue
  const seen=new Set<string>()
  if(d.leadRoleId)seen.add(d.leadRoleId)
  for(const p of d.participants)seen.add(p.roleId)
  for(const rid of seen)activeLoad.set(rid,(activeLoad.get(rid)||0)+1)
 }

 const memberMap=new Map<string,AgentPoolMemberView>()
 if(Array.isArray(rawPool?.members)){
  for(const m of rawPool.members){
   if(!m?.roleId||memberMap.has(m.roleId))continue
   const role=by(roles as any[],'roleId',m.roleId)
   const eph=ephMap.get(m.roleId)
   memberMap.set(m.roleId,{
    roleId:m.roleId,
    name:m.name||role?.name||m.roleId,
    avatar:m.avatar??role?.avatar??null,
    permissionMode:m.permissionMode??role?.permissionMode??null,
    studioAuthority:Boolean(m.studioAuthority??role?.studioAuthority),
    archived:Boolean(m.archived??role?.archived),
    isEphemeral:Boolean(m.isEphemeral||eph),
    ephemeralDemandId:m.ephemeralDemandId??eph?.demandId??null,
    activeDemandCount:typeof m.activeDemandCount==='number'?m.activeDemandCount:(activeLoad.get(m.roleId)||0)
   })
  }
 }else{
  for(const r of roles){
   const eph=ephMap.get(r.roleId)
   memberMap.set(r.roleId,{
    roleId:r.roleId,
    name:r.name,
    avatar:r.avatar??null,
    permissionMode:r.permissionMode??null,
    studioAuthority:Boolean(r.studioAuthority),
    archived:Boolean(r.archived),
    isEphemeral:Boolean(eph),
    ephemeralDemandId:eph?.demandId??null,
    activeDemandCount:activeLoad.get(r.roleId)||0
   })
  }
 }

 return {
  config,
  members:[...memberMap.values()],
  ephemeralRoles:[...ephMap.values()],
  ephemeralRoleIds:new Set(ephMap.keys())
 }
}

export async function fetchEphemeralRoles():Promise<readonly EphemeralRoleRecord[]>{
 try{
  const res=await api('task-space/ephemeral-roles')
  return Array.isArray(res?.items)?res.items:[]
 }catch{
  return []
 }
}

export async function fetchBranchPeers(project:string,branch:string,subtopic?:string|null){
 try{
  const qs=new URLSearchParams({project,branch,...(subtopic?{subtopic}:{})})
  const res=await api('cli/worktrees/peers?'+qs.toString())
  return Array.isArray(res?.peers)?res.peers:null
 }catch(e:any){
  if(e?.status===404)return null
  throw e
 }
}

export async function recallPeerSessions(app:any,input:{project:string,branch:string|null,subtopic?:string|null,chatIds?:string[],roleId?:string,prompt?:string}){
 const targets=input.chatIds?.filter(Boolean)||[]
 let primaryChatId:string|null=targets[0]||null
 let rehydrated=false
 const unarchiveFallback=async()=>{
  const chatById=new Map<string,any>((app.chats||[]).map((c:any)=>[c.chatId,c]))
  for(const cid of targets){
   const row=chatById.get(cid)
   if(!row||row.status==='archived'){
    await api('chats/'+cid+'/unarchive',row?.revision!==undefined?{expectedRevision:row.revision}:{})
   }
  }
 }
 if(input.branch){
  try{
   const res=await api('cli/worktrees/recall-branch',{
    project:input.project,
    branch:input.branch,
    ...(targets.length?{chatIds:targets}:{}),
    ...(input.roleId?{roleId:input.roleId}:{}),
    ...(input.subtopic?{subtopic:input.subtopic}:{}),
    ...(input.prompt?{prompt:input.prompt}:{})
   })
   primaryChatId=res?.primaryChatId||res?.recalledChatIds?.[0]||primaryChatId
   rehydrated=Boolean(res?.rehydrated)
  }catch(e:any){
   if(e?.status===404){
    await unarchiveFallback()
   }else{
    throw e
   }
  }
 }else if(targets.length){
  await unarchiveFallback()
 }
 if(app.refresh)await app.refresh()
 app.invalidate?.()
 return {primaryChatId,rehydrated}
}

export function Action({submit,children,...props}:any){
 const [busy,set]=useState(false),app=useApp()
 const isIcon=String(props.className||'').split(/\s+/).includes('icon')
 return <button type="button" {...props} disabled={props.disabled||busy} onClick={async(e)=>{
   if(props.onClick)props.onClick(e)
   if(e.defaultPrevented)return
   set(true)
   try{if(await submit()!==false)app.invalidate()}
   catch(e:any){if(e.status===409)app.invalidate();notice(e.status===409?'内容已变更，请重新打开后再提交':e.message)}
   finally{set(false)}
 }}>{busy&&!isIcon?'处理中…':children}</button>
}
