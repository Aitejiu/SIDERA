import {visibleText} from '../../shared/shareText'
export type Entry = {
  id: number
  lane: 0 | 1 | 2
  label: string
  title: string
  at: number
  ms?: number
  input?: string
  output?: string
  failed?: boolean
  pending?: boolean
  path?:string
  line?:number
  additions?:number
  deletions?:number
  exitCode?:number
  todos?:{text:string,status:string}[]
}
export const duration = (ms:number) => ms < 1000 ? Math.round(ms)+' ms'
  : ms < 60000 ? +(ms/1000).toFixed(1)+' 秒'
  : (ms>=3600000?Math.floor(ms/3600000)+' 时 ':'')+(Math.floor(ms/60000)%60)+' 分 '+Math.floor(ms/1000)%60+' 秒'

function parse(text:any) {
  if(typeof text!=='string')return text
  try{return JSON.parse(text)}catch{return text}
}

function readable(value:any):string{
 const data=parse(value)
 if(data==null)return ''
 if(typeof data!=='object')return String(data)
 if(Array.isArray(data.items)&&data.items.every(x=>x?.path))
  return data.items.map(x=>[x.path,x.description].filter(Boolean).join('\n')).join('\n\n')
 return [data.text,data.stdout,data.stderr,data.message].filter(x=>typeof x==='string').join('\n')||JSON.stringify(data,null,2)
}

function toolInfo(d){
 const arg=parse(d.input)||{}
 const name=String(d.name||d.tool||'')
 const code=typeof arg.code==='string'?arg.code:''
 const skill=/read_role_skill/.test(code)
 const list=arg.todos||arg.steps||arg.plan
 const todo=/todo_?write|update_(plan|steps)/i.test(name)||Array.isArray(list)
 const todos=Array.isArray(list)?list.map(x=>({
  text:typeof x==='string'?x:x?.content||x?.step||x?.text||x?.title||x?.description||'待办事项',
  status:x?.status||'pending'
 })):undefined
 const label=todo?'更新待办清单':skill?(/search\(/.test(code)?'搜索技能':'读取技能'):
  /shell|bash|terminal|exec_command/i.test(name)?'运行':/edit|patch/i.test(name)?'编辑':
  /write/i.test(name)?'写入':/search|grep|glob/i.test(name)?'搜索':/read|list/i.test(name)?'读取':
  /agent|task|dispatch/i.test(name)?'子任务':'执行'
 const file=arg.path||arg.filePath||arg.file_path
 const path=['读取','编辑','写入'].includes(label)&&typeof file==='string'?file:undefined
 const command=arg.command||arg.cmd
 const subject=command||file||arg.pattern||arg.query||arg.description||arg.prompt||
  code.match(/(?:skillName|query):\s*["']([^"']+)/)?.[1]||
  (/execute/i.test(name)||code?'脚本':name.replace(/_/g,' ')||'操作')
 const title=todo?(todos?'('+todos.filter(x=>x.status==='completed').length+'/'+todos.length+')':''):
  String(subject).trim().split('\n')[0]
 const before=arg.oldText??arg.old_string??arg.oldString
 const after=arg.newText??arg.new_string??arg.newString??arg.content
 const input=todo?'':command||code||(after!=null?[before,after].filter(Boolean).join('\n'):readable(arg))
 const content=Array.isArray(d.content)?d.content.map(x=>x.text).join('\n'):d.content
 const result=parse(content||d.output)
 const exitCode=d.exitCode??result?.exitCode??result?.exit_code
 return {label,title,path,todos,input:String(input),output:todo?'':readable(result),exitCode,
   line:arg.startLine??arg.start_line??arg.line??arg.offset,
   additions:d.additions??result?.additions,deletions:d.deletions??result?.deletions}
}

// A full tool.update is a snapshot; subsequent deltas extend that snapshot.
export function actions(records:any[]):Entry[]{
 const calls=new Map<string,any>()
 for(const r of records){
  const d=r.data
  if(!r.kind.startsWith('tool.')||!d?.toolCallId)continue
  const at=Date.parse(r.createdAt)
  const call=calls.get(d.toolCallId)||{at,id:r.sequence}
  Object.assign(call,d)
  if(d.inputDelta)call.input=(typeof call.input==='string'?call.input:'')+d.inputDelta
  if(d.outputDelta)call.output=(call.output||'')+d.outputDelta
  if(r.kind==='tool.result')call.end=at
  calls.set(d.toolCallId,call)
 }
 return [...calls.values()].map(d=>{
  const info=toolInfo(d)
  return {id:d.id,at:d.at,ms:d.end==null?undefined:d.end-d.at,lane:2,...info,
   failed:d.ok===false||!!info.exitCode,pending:d.end==null}
 })
}

function events(records:any[]){
  const rows=actions(records)
  let thinking:Entry|undefined,reply:Entry|undefined
  for(const r of records){
    const d=r.data,at=Date.parse(r.createdAt),id=r.sequence
    if(thinking&&r.kind!=='reasoning.delta'){
      thinking.ms=at-thinking.at
      thinking=undefined
    }
    switch(r.kind){
      case 'input.submitted':rows.push({id,at,lane:0,label:'用户',title:visibleText(d.text)||'附件'});break
      case 'directory.changed':rows.push({id,at,lane:0,label:'工作区',title:d.toDirectory||'切换工作目录'});break
      case 'chat.shell_command':rows.push({id,at,lane:2,label:'终端',title:d.command,input:d.command,
        output:[d.stdout,d.stderr].filter(Boolean).join('\n'),failed:d.exitCode!==0,ms:d.durationMs});break
      case 'reasoning.delta':
        if(!thinking){
          thinking={id,at,lane:1,label:'模型',title:'思考'}
          rows.push(thinking)
        }
        thinking.ms=at-thinking.at
        break
      case 'reply.delta':
        if(!reply){
          reply={id,at,lane:1,label:'助手',title:''}
          rows.push(reply)
        }
        reply.title+=d.delta
        reply.ms=at-reply.at
        break
      case 'tool.start':reply=undefined;break
      case 'terminal':{
        const failed=d.outcome==='failed',change=d.turnChangesSummary
        if(change)rows.push({id,at,lane:2,label:'变更',title:change.fileCount+' 个文件 · +'+change.additions+' −'+change.deletions,
          output:change.files.map(f=>f.file+'    +'+f.additions+'  −'+f.deletions).join('\n')})
        if(reply){
          reply.ms=at-reply.at
          reply.failed=failed
        }else rows.push({id:change?-id:id,at,lane:1,label:'助手',title:visibleText(d.text)||d.reasonCode||(failed?'执行失败':d.outcome==='interrupted'?'已中断':'本轮完成'),failed})
        break
      }
    }
  }
  return rows.sort((a,b)=>a.at-b.at)
}

export function rounds(records:any[]){
  // A queued question has no executionId until its input.accepted event.
  const accepted=new Map(records.filter(r=>r.kind==='input.accepted').map(r=>[r.data.inputId,r.data.executionId]))
  const groups=new Map<string,any[]>()
  for(const r of records){
    const key=r.executionId||accepted.get(r.data?.inputId)||r.data?.inputId
    if(!key&&!['chat.shell_command','directory.changed'].includes(r.kind))continue
    const group=key||'local:'+r.sequence
    if(!groups.has(group))groups.set(group,[])
    groups.get(group)!.push(r)
  }
  let num=0
  return [...groups].flatMap(([key,rs])=>{
    const rows=events(rs)
    if(!rows.length)return []
    const local=key.startsWith('local:')
    const at=rows[0].at
    const start=Date.parse(rs.find(r=>r.kind==='input.accepted')?.createdAt)||at
    const end=Math.max(...rows.map(v=>v.at+(v.ms||0)))
    return [{key,rows,start,end,ms:Math.max(0,end-start),num:local?0:++num}]
  })
}

export type Round=ReturnType<typeof rounds>[number]
export function layout(groups:Round[],mode:number){
  let cursor=0
  const zero=groups[0]?.rows[0].at||0
  const spans=groups.flatMap(group=>{
    const offset=cursor
    if(mode===0)cursor+=Math.max(1,group.ms)
    return group.rows.map(row=>{
      const left=mode===2?cursor++:mode===1?row.at-zero:offset+Math.max(0,row.at-group.start)
      const width=mode===2?1:row.ms||0
      return {row,left,width}
    })
  })
  const total=Math.max(1,cursor,...spans.map(s=>s.left+s.width))
  return spans.map(s=>({row:s.row,left:s.left*100/total,width:s.width*100/total}))
}
