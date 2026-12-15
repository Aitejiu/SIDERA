import {useState} from 'react'
import {base,notice,useApp} from '../core'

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

export const EMPTY_OVERVIEW={summary:'',milestones:[],notes:[]}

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
