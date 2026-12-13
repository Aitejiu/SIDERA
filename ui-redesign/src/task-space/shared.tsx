import {useState} from 'react'
import {notice,useApp} from '../core'

export const categories={feature:'功能',maintenance:'维护',bugfix:'缺陷',research:'调研'}
export const states={backlog:'待规划',in_progress:'推进中',done:'已完成',needs_me:'需要我处理'}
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
