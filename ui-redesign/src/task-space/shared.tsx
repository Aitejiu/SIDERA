import {useState} from 'react'
import {api,base,by,notice,useApp} from '../core'

export const categories={feature:'功能',maintenance:'维护',bugfix:'缺陷',research:'调研'}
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
export const rosterSlots=[
 ['executorRoleId','executor','全栈开发'],
 ['designerRoleId','designer','UI 设计'],
 ['reviewerRoleId','reviewer','代码审查'],
 ['verifierRoleId','verifier','测试验证']
] as const
export const pulseLabel={idle:'空闲',paused_error:'暂停',running:'运行中',queued:'排队',waiting_answer:'待答复'}
export const options=(map)=>Object.entries(map).map(([id,label])=>({id,label}))
export const roleOptions=app=>app.roles.filter(r=>!r.archived).map(r=>({id:r.roleId,label:r.name}))
export const chatOptions=cs=>cs.filter(c=>c.status!=='archived').map(c=>({id:c.chatId,label:c.title,hint:c.directory||'日常对话'}))
export const rootOf=(app,c)=>app.work[c.chatId]?.git?.repoRoot||c.directory||''
export const boardPath=p=>'task-space/board?project='+encodeURIComponent(p)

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
export const workstreamGateLabels={
 active:'推进中',
 awaiting_plan_approval:'待你确认安排',
 awaiting_merge_approval:'待你确认合入',
 merged_archived:'已合入归档'
} as const
export const EMPTY_OVERVIEW={summary:'',milestones:[],notes:[],workstreams:[]}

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

export function extractBlackboardSummary(markdown:string,maxChars=600,maxLines=8):string{
 const trimmed=(markdown||'').trim()
 if(!trimmed)return ''
 const lines=trimmed.split(/\r?\n/)
 const kept:string[]=[]
 let inFence=false,usedChars=0,nonEmpty=0,truncated=false
 for(const line of lines){
  const isFence=/^\s*```/.test(line)
  if(!inFence&&nonEmpty>=maxLines){truncated=true;break}
  const nextLen=usedChars+line.length+(kept.length?1:0)
  if(!inFence&&nextLen>maxChars&&kept.length){truncated=true;break}
  if(isFence){
   if(!inFence&&usedChars>maxChars*0.7){truncated=true;break}
   inFence=!inFence
  }
  kept.push(line)
  usedChars=nextLen
  if(line.trim())nonEmpty+=1
 }
 if(inFence)kept.push('```')
 let out=kept.join('\n').trimEnd()
 if(out.length>maxChars&&!out.endsWith('```')){
  out=out.slice(0,maxChars-1).trimEnd()+'…'
 }else if(truncated&&!out.endsWith('…')){
  out=out.endsWith('```')?out+'\n…':out+'…'
 }
 return out
}

export function resolveProjectProgress(data:any){
 if(data?.panorama?.progress)return data.panorama.progress
 const tasks=data?.tasks||[]
 const overview=data?.projectOverview||data?.space?.projectOverview||EMPTY_OVERVIEW
 const milestones=overview.milestones||[]
 const notes=overview.notes||[]
 let completedTasks=0,verifiedTasks=0,failedTasks=0,awaitingSignoffTasks=0
 for(const t of tasks){
  if(t.effectiveStatus==='done')completedTasks+=1
  if(t.verificationStatus==='passed')verifiedTasks+=1
  else if(t.verificationStatus==='failed')failedTasks+=1
  if(t.effectiveStatus==='needs_me'&&t.verificationStatus==='passed'&&t.effectiveNeedsMeReason==='review'){
   awaitingSignoffTasks+=1
  }
 }
 let milestonesCompleted=0,milestonesLocked=0
 for(const m of milestones){
  if(m.status==='locked_pass'){milestonesCompleted+=1;milestonesLocked+=1}
  else if(m.status==='verified'){milestonesCompleted+=1}
 }
 let openNotes=0,resolvedNotes=0
 for(const n of notes){if(n.resolved)resolvedNotes+=1;else openNotes+=1}
 const totalTasks=tasks.length
 return {
  totalTasks,completedTasks,verifiedTasks,failedTasks,awaitingSignoffTasks,
  completionRate:totalTasks>0?Math.round(completedTasks/totalTasks*100):0,
  verificationRate:totalTasks>0?Math.round(verifiedTasks/totalTasks*100):0,
  milestonesTotal:milestones.length,milestonesCompleted,milestonesLocked,openNotes,resolvedNotes
 }
}

export function mergeBranchPanorama(app:any,data:any){
 const project=data?.space?.projectKey||''
 const baseBranch=data?.panorama?.baseBranch||data?.space?.conventions?.baseBranch?.trim()||'main'
 const currentBranch=data?.currentBranch||null
 const tasks=data?.tasks||[]
 const taskById=new Map<string,any>(tasks.map((t:any)=>[t.taskId,t]))
 const runningTaskChatIds=new Set<string>()
 for(const t of tasks){
  if(t.activeChatId&&!t.sessionDetached&&(t.pulse?.runState==='running'||t.pulse?.runState==='queued')){
   runningTaskChatIds.add(t.activeChatId)
  }
 }
 const map=new Map<string,any>()
 const ensure=(key:string,branch:string|null,subtopic:string|null)=>{
  let entry=map.get(key)
  if(!entry){
   entry={
    key,branch,subtopic,
    label:branch||subtopic||key.replace(/^worktree:/,''),
    isBase:branch!==null&&branch===baseBranch,
    isCurrent:branch!==null&&currentBranch!==null&&branch===currentBranch,
    latestCommitSha:null as string|null,
    latestCommitAt:'',
    latestUpdatedAt:'',
    taskIds:new Set<string>(),
    chatIds:new Set<string>(),
    worktreePaths:new Set<string>(),
    taskCount:0,doneCount:0,verifiedCount:0,failedCount:0,needsMeCount:0,runningCount:0
   }
   map.set(key,entry)
  }else if(!entry.subtopic&&subtopic){
   entry.subtopic=subtopic
  }
  return entry
 }

 if(Array.isArray(data?.panorama?.branches)){
  for(const b of data.panorama.branches){
   const e=ensure(b.key,b.branch??null,b.subtopic??null)
   e.isBase=Boolean(b.isBase)
   e.isCurrent=Boolean(b.isCurrent)
   e.latestCommitSha=b.latestCommitSha??null
   e.latestUpdatedAt=b.latestUpdatedAt||''
   e.taskCount=b.taskCount||0
   e.doneCount=b.doneCount||0
   e.verifiedCount=b.verifiedCount||0
   e.failedCount=b.failedCount||0
   e.needsMeCount=b.needsMeCount||0
   e.runningCount=b.runningCount||0
   for(const tid of b.taskIds||[])e.taskIds.add(tid)
   for(const cid of b.chatIds||[])e.chatIds.add(cid)
   for(const wp of b.worktreePaths||[])e.worktreePaths.add(wp)
  }
 }else{
  if(currentBranch)ensure('branch:'+currentBranch,currentBranch,null)
  for(const t of tasks){
   const branch=t.branch?.trim()||null
   const subtopic=t.subtopic?.trim()||null
   const key=branch?'branch:'+branch:subtopic?'subtopic:'+subtopic:t.worktreePath?'worktree:'+base(t.worktreePath):null
   if(!key)continue
   const e=ensure(key,branch,subtopic)
   e.taskIds.add(t.taskId)
   e.taskCount+=1
   if(t.effectiveStatus==='done')e.doneCount+=1
   if(t.verificationStatus==='passed')e.verifiedCount+=1
   else if(t.verificationStatus==='failed')e.failedCount+=1
   if(t.effectiveStatus==='needs_me')e.needsMeCount+=1
   if(!t.sessionDetached&&(t.pulse?.runState==='running'||t.pulse?.runState==='queued'))e.runningCount+=1
   if(t.activeChatId&&!t.sessionDetached)e.chatIds.add(t.activeChatId)
   if(t.worktreePath)e.worktreePaths.add(t.worktreePath)
   if((t.updatedAt||'')>e.latestUpdatedAt)e.latestUpdatedAt=t.updatedAt||''
   if(t.commitSha&&(t.updatedAt||'')>=e.latestCommitAt){e.latestCommitSha=t.commitSha;e.latestCommitAt=t.updatedAt||''}
  }
 }

 const linkedChatBuckets=new Map<string,any>()
 for(const e of map.values()){
  for(const cid of e.chatIds)linkedChatBuckets.set(cid,e)
 }
 const chatBranchOf=(cid:string)=>app.work?.[cid]?.git?.branch?.trim()||null
 const chatById=new Map<string,any>()
 for(const c of app.chats||[]){
  chatById.set(c.chatId,c)
  if(c.status==='archived'||rootOf(app,c)!==project)continue
  const git=app.work?.[c.chatId]?.git
  const branch=chatBranchOf(c.chatId)
  const subtopic=c.subtopic?.trim()||null
  const isRunning=app.running===c.chatId||c.runState==='running'
  const existingBucket=linkedChatBuckets.get(c.chatId)
  if(!branch&&existingBucket){
   if(!existingBucket.subtopic&&subtopic)existingBucket.subtopic=subtopic
   if((c.updatedAt||'')>existingBucket.latestUpdatedAt)existingBucket.latestUpdatedAt=c.updatedAt||''
   if(isRunning&&!runningTaskChatIds.has(c.chatId))existingBucket.runningCount+=1
   continue
  }
  const key=branch?'branch:'+branch:subtopic?'subtopic:'+subtopic:null
  if(!key)continue
  const e=ensure(key,branch,subtopic)
  e.chatIds.add(c.chatId)
  if(git?.isWorktree&&c.directory)e.worktreePaths.add(c.directory)
  if((c.updatedAt||'')>e.latestUpdatedAt)e.latestUpdatedAt=c.updatedAt||''
  if(isRunning&&!runningTaskChatIds.has(c.chatId))e.runningCount+=1
 }

 const taskPriority=(t:any)=>t.effectiveStatus==='needs_me'?0:t.effectiveStatus==='in_progress'?1:t.effectiveStatus==='backlog'?2:3
 return [...map.values()]
  .sort((a,b)=>{
   if(a.isBase!==b.isBase)return a.isBase?-1:1
   if(a.isCurrent!==b.isCurrent)return a.isCurrent?-1:1
   if((a.runningCount>0)!==(b.runningCount>0))return a.runningCount>0?-1:1
   if((a.needsMeCount>0)!==(b.needsMeCount>0))return a.needsMeCount>0?-1:1
   if(a.latestUpdatedAt!==b.latestUpdatedAt)return b.latestUpdatedAt.localeCompare(a.latestUpdatedAt)
   return a.label.localeCompare(b.label)
  })
  .map(e=>{
   const linkedChats=[...e.chatIds]
    .filter(cid=>{
     if(chatById.get(cid)?.status==='archived')return false
     const chatBranch=chatBranchOf(cid)
     return !(e.branch&&chatBranch&&chatBranch!==e.branch)
    })
    .sort((a,b)=>{
     const ma=e.branch&&chatBranchOf(a)===e.branch?1:0
     const mb=e.branch&&chatBranchOf(b)===e.branch?1:0
     if(ma!==mb)return mb-ma
     return (chatById.get(b)?.updatedAt||'').localeCompare(chatById.get(a)?.updatedAt||'')
    })
   const linkedTasks=[...e.taskIds]
    .map(tid=>taskById.get(tid))
    .filter(Boolean)
    .sort((a,b)=>taskPriority(a)-taskPriority(b)||(b.updatedAt||'').localeCompare(a.updatedAt||''))
   return {
    key:e.key,branch:e.branch,subtopic:e.subtopic,label:e.label,
    isBase:e.isBase,isCurrent:e.isCurrent,
    latestCommitSha:e.latestCommitSha,latestUpdatedAt:e.latestUpdatedAt,
    worktreePaths:[...e.worktreePaths],
    taskCount:e.taskCount,doneCount:e.doneCount,verifiedCount:e.verifiedCount,
    failedCount:e.failedCount,needsMeCount:e.needsMeCount,runningCount:e.runningCount,
    chatCount:linkedChats.length,
    primaryChatId:linkedChats[0]||null,
    primaryTask:linkedTasks[0]||null
   }
  })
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

export function buildWorkstreamTracks(app:any,data:any){
 const project=data?.space?.projectKey||''
 const baseBranch=data?.panorama?.baseBranch||data?.space?.conventions?.baseBranch?.trim()||'main'
 const currentBranch=data?.currentBranch||null
 const tasks:readonly any[]=data?.tasks||[]
 const overview=data?.projectOverview||data?.space?.projectOverview||EMPTY_OVERVIEW
 const workstreams:readonly any[]=Array.isArray(overview.workstreams)?overview.workstreams:[]
 const panorama=mergeBranchPanorama(app,data)

 const map=new Map<string,any>()
 const ensure=(key:string,branch:string|null,subtopic:string|null)=>{
  let entry=map.get(key)
  if(!entry){
   entry={
    key,branch,subtopic,
    title:subtopic||branch||key.replace(/^(branch|subtopic|worktree):/,''),
    label:branch||subtopic||key.replace(/^worktree:/,''),
    isBase:branch!==null&&branch===baseBranch,
    isCurrent:branch!==null&&currentBranch!==null&&branch===currentBranch,
    gateState:'active' as 'active'|'awaiting_plan_approval'|'awaiting_merge_approval'|'merged_archived',
    isolatedExperiment:false,
    planSummary:'',
    mergeSummary:'',
    archivedAt:null as string|null,
    hasWorkstreamRecord:false,
    latestCommitSha:null as string|null,
    latestCommitAt:'',
    latestUpdatedAt:'',
    worktreePaths:new Set<string>(),
    linkedChatIds:new Set<string>(),
    tasks:[] as any[],
    peersMap:new Map<string,any>(),
    taskCount:0,doneCount:0,needsMeCount:0,runningCount:0
   }
   map.set(key,entry)
  }else{
   if(!entry.branch&&branch)entry.branch=branch
   if(!entry.subtopic&&subtopic){
    entry.subtopic=subtopic
    if(!entry.hasWorkstreamRecord&&entry.title===entry.branch)entry.title=subtopic
   }
  }
  return entry
 }

 for(const ws of workstreams){
  const branch=ws.branch?.trim()||null
  const subtopic=ws.subtopic?.trim()||null
  const key=ws.key||(branch?'branch:'+branch:subtopic?'subtopic:'+subtopic:null)
  if(!key)continue
  const e=ensure(key,branch,subtopic)
  e.hasWorkstreamRecord=true
  if(ws.title?.trim())e.title=ws.title.trim()
  e.gateState=ws.gateState||'active'
  e.isolatedExperiment=Boolean(ws.isolatedExperiment)
  e.planSummary=ws.planSummary||''
  e.mergeSummary=ws.mergeSummary||''
  e.archivedAt=ws.archivedAt??null
  if((ws.updatedAt||'')>e.latestUpdatedAt)e.latestUpdatedAt=ws.updatedAt||''
 }

 for(const b of panorama){
  const e=ensure(b.key,b.branch??null,b.subtopic??null)
  e.isBase=Boolean(b.isBase)
  e.isCurrent=Boolean(b.isCurrent)
  if(b.latestCommitSha&&!e.latestCommitSha)e.latestCommitSha=b.latestCommitSha
  if((b.latestUpdatedAt||'')>e.latestUpdatedAt)e.latestUpdatedAt=b.latestUpdatedAt||''
  for(const wp of b.worktreePaths||[])e.worktreePaths.add(wp)
 }

 const unassignedOpenTasks:any[]=[]
 const standaloneDoneTasks:any[]=[]
 const taskChatTrack=new Map<string,any>()
 const taskOrder=(t:any)=>(t.effectiveStatus==='needs_me'?0:t.effectiveStatus==='in_progress'?1:t.effectiveStatus==='backlog'?2:3)

 for(const t of tasks){
  const branch=t.branch?.trim()||null
  const subtopic=t.subtopic?.trim()||null
  const key=branch?'branch:'+branch:subtopic?'subtopic:'+subtopic:t.worktreePath?'worktree:'+base(t.worktreePath):null
  if(!key){
   if(t.effectiveStatus==='done')standaloneDoneTasks.push(t)
   else unassignedOpenTasks.push(t)
   continue
  }
  const e=ensure(key,branch,subtopic)
  e.tasks.push(t)
  e.taskCount+=1
  if(t.effectiveStatus==='done')e.doneCount+=1
  if(t.effectiveStatus==='needs_me')e.needsMeCount+=1
  if(!t.sessionDetached&&(t.pulse?.runState==='running'||t.pulse?.runState==='queued'))e.runningCount+=1
  if(t.worktreePath)e.worktreePaths.add(t.worktreePath)
  if(t.activeChatId){e.linkedChatIds.add(t.activeChatId);taskChatTrack.set(t.activeChatId,e)}
  if((t.updatedAt||'')>e.latestUpdatedAt)e.latestUpdatedAt=t.updatedAt||''
  if(t.commitSha&&(t.updatedAt||'')>=e.latestCommitAt){e.latestCommitSha=t.commitSha;e.latestCommitAt=t.updatedAt||''}
 }

 const byWorktree=new Map<string,any>()
 for(const e of map.values()){
  for(const wp of e.worktreePaths)byWorktree.set(wp,e)
 }

 const attachPeer=(e:any,c:any,branch:string|null)=>{
  if(e.peersMap.has(c.chatId))return
  const role=c.roleId?by(app.roles||[],'roleId',c.roleId):null
  const archived=c.status==='archived'
  const running=!archived&&(app.running===c.chatId||c.runState==='running')
  e.peersMap.set(c.chatId,{
   chatId:c.chatId,
   roleId:c.roleId||null,
   role,
   roleName:role?.name||'智能体',
   permissionMode:role?.permissionMode||null,
   title:c.title||role?.name||'对话',
   branch,
   subtopic:c.subtopic||e.subtopic||null,
   directory:c.directory||null,
   archived,
   status:archived?'archived':'active',
   running,
   revision:c.revision,
   updatedAt:c.updatedAt||''
  })
  if(running)e.runningCount=Math.max(e.runningCount,1)
  if((c.updatedAt||'')>e.latestUpdatedAt)e.latestUpdatedAt=c.updatedAt||''
 }

 for(const c of app.chats||[]){
  const archived=c.status==='archived'
  const liveGit=app.work?.[c.chatId]?.git
  const savedGit=archived?readArchivedChatGit(c.chatId):null
  const branch=liveGit?.branch?.trim()||savedGit?.branch||null
  const repoRoot=liveGit?.repoRoot||savedGit?.repoRoot||c.directory||''
  const subtopic=c.subtopic?.trim()||null
  const linkedTrack=taskChatTrack.get(c.chatId)||(c.directory?byWorktree.get(c.directory):undefined)
  const inProject=repoRoot===project||Boolean(linkedTrack)
  if(!inProject)continue

  if(branch){
   if(branch===baseBranch&&!map.has('branch:'+branch))continue
   const e=ensure('branch:'+branch,branch,subtopic)
   attachPeer(e,c,branch)
  }else if(linkedTrack){
   attachPeer(linkedTrack,c,linkedTrack.branch)
  }else if(subtopic){
   const bySub=map.get('subtopic:'+subtopic)||[...map.values()].find(x=>x.subtopic===subtopic)
   const e=bySub||ensure('subtopic:'+subtopic,null,subtopic)
   attachPeer(e,c,e.branch)
  }
 }

 const managerChatId=data?.space?.managerChatId||null
 const activeTracks:any[]=[]
 const completedTracks:any[]=[]
 const pendingGates:any[]=[]

 for(const e of map.values()){
  const peers=[...e.peersMap.values()].sort((a,b)=>{
   if(a.archived!==b.archived)return a.archived?1:-1
   if(a.running!==b.running)return a.running?-1:1
   return (b.updatedAt||'').localeCompare(a.updatedAt||'')
  })
  const openTasks=e.tasks.filter((t:any)=>t.effectiveStatus!=='done').sort((a:any,b:any)=>taskOrder(a)-taskOrder(b)||(b.updatedAt||'').localeCompare(a.updatedAt||''))
  const doneTasks=e.tasks.filter((t:any)=>t.effectiveStatus==='done').sort((a:any,b:any)=>(b.updatedAt||'').localeCompare(a.updatedAt||''))
  const isPendingGate=e.gateState==='awaiting_plan_approval'||e.gateState==='awaiting_merge_approval'
  const hasNonManagerActivePeer=peers.some(p=>!p.archived&&p.chatId!==managerChatId)
  const track={
   key:e.key,branch:e.branch,subtopic:e.subtopic,title:e.title,label:e.label,
   isBase:e.isBase,isCurrent:e.isCurrent,
   gateState:e.gateState,isolatedExperiment:e.isolatedExperiment,
   planSummary:e.planSummary,mergeSummary:e.mergeSummary,archivedAt:e.archivedAt,
   hasWorkstreamRecord:e.hasWorkstreamRecord,
   latestCommitSha:e.latestCommitSha,latestUpdatedAt:e.latestUpdatedAt,
   worktreePaths:[...e.worktreePaths],
   tasks:e.tasks,openTasks,doneTasks,peers,
   taskCount:e.taskCount,doneCount:e.doneCount,needsMeCount:e.needsMeCount,runningCount:e.runningCount
  }

  if(e.isBase&&e.taskCount===0&&!isPendingGate&&!e.isolatedExperiment&&e.gateState!=='merged_archived'){
   continue
  }
  if(e.gateState==='merged_archived'){
   completedTracks.push(track)
   continue
  }
  if(isPendingGate)pendingGates.push(track)
  const allTasksDone=!e.isBase&&e.taskCount>0&&e.doneCount===e.taskCount&&e.needsMeCount===0&&e.runningCount===0&&!isPendingGate
  const onlyArchivedPeers=!e.isBase&&e.taskCount===0&&!isPendingGate&&!e.hasWorkstreamRecord&&peers.length>0&&!hasNonManagerActivePeer
  if(allTasksDone||onlyArchivedPeers){
   completedTracks.push(track)
  }else if(e.taskCount>0||isPendingGate||e.isolatedExperiment||hasNonManagerActivePeer||(e.hasWorkstreamRecord&&!e.isBase)){
   activeTracks.push(track)
  }
 }

 const gateRank=(g:string)=>g==='awaiting_merge_approval'?0:g==='awaiting_plan_approval'?1:2
 pendingGates.sort((a,b)=>gateRank(a.gateState)-gateRank(b.gateState)||(b.latestUpdatedAt||'').localeCompare(a.latestUpdatedAt||''))
 activeTracks.sort((a,b)=>{
  const ga=gateRank(a.gateState),gb=gateRank(b.gateState)
  if(ga!==gb)return ga-gb
  if((a.needsMeCount>0)!==(b.needsMeCount>0))return a.needsMeCount>0?-1:1
  if((a.runningCount>0)!==(b.runningCount>0))return a.runningCount>0?-1:1
  if(a.latestUpdatedAt!==b.latestUpdatedAt)return b.latestUpdatedAt.localeCompare(a.latestUpdatedAt)
  return a.title.localeCompare(b.title)
 })
 completedTracks.sort((a,b)=>(b.archivedAt||b.latestUpdatedAt||'').localeCompare(a.archivedAt||a.latestUpdatedAt||''))
 unassignedOpenTasks.sort((a,b)=>taskOrder(a)-taskOrder(b)||(b.updatedAt||'').localeCompare(a.updatedAt||''))
 standaloneDoneTasks.sort((a,b)=>(b.updatedAt||'').localeCompare(a.updatedAt||''))

 return {activeTracks,completedTracks,pendingGates,unassignedOpenTasks,standaloneDoneTasks}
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
 return <button {...props} disabled={props.disabled||busy} onClick={async()=>{
   set(true)
   try{if(await submit()!==false)app.invalidate()}
   catch(e:any){if(e.status===409)app.invalidate();notice(e.status===409?'内容已变更，请重新打开后再提交':e.message)}
   finally{set(false)}
 }}>{busy&&!isIcon?'处理中…':children}</button>
}
