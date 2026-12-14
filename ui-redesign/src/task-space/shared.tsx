import {useState} from 'react'
import {notice,useApp} from '../core'

export const categories={feature:'功能',maintenance:'维护',bugfix:'缺陷',research:'调研'}
export const states={backlog:'待规划',in_progress:'推进中',done:'已完成',needs_me:'需要我处理'}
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

export function Action({submit,children,...props}:any){
 const [busy,set]=useState(false),app=useApp()
 return <button {...props} disabled={props.disabled||busy} onClick={async()=>{
   set(true)
   try{await submit();app.invalidate()}
   catch(e:any){if(e.status===409)app.invalidate();notice(e.status===409?'内容已变更，请重新打开后再提交':e.message)}
   finally{set(false)}
 }}>{busy?'处理中…':children}</button>
}
