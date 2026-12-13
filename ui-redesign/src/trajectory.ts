import {visibleText} from './task-space/shareText'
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
}
export const duration = (ms:number) => ms < 1000 ? Math.round(ms)+' ms'
  : ms < 60000 ? +(ms/1000).toFixed(1)+' 秒'
  : (ms>=3600000?Math.floor(ms/3600000)+' 时 ':'')+(Math.floor(ms/60000)%60)+' 分 '+Math.floor(ms/1000)%60+' 秒'

function parse(text:any) {
  if(typeof text!=='string')return text
  try{return JSON.parse(text)}catch{return text}
}

function toolInfo(d){
  const arg=parse(d.input)||{}
  const name=d.name||d.tool||'工具'
  const code=arg.code||''
  const skill=/read_role_skill/.test(code)
  const label=skill?(/search\(/.test(code)?'搜索技能':'读取技能'):
    /shell|bash|terminal|exec_command/i.test(name)?'运行':/edit|patch/i.test(name)?'编辑':
    /write/i.test(name)?'写入':/search|grep|glob/i.test(name)?'搜索':/read|list/i.test(name)?'读取':
    /agent|task|dispatch/i.test(name)?'子任务':name==='execute'?'执行':'工具'
  const title=arg.command||arg.cmd||arg.path||arg.filePath||arg.file_path||arg.pattern||
    arg.description||arg.prompt||code.match(/(?:skillName|query):\s*["']([^"']+)/)?.[1]||code||
    (typeof arg==='string'?arg:name)
  const input=[arg.command||arg.cmd||code||title,arg.oldText||arg.old_string,arg.newText||arg.new_string||arg.content].filter(Boolean).join('\n')
  const content=Array.isArray(d.content)?d.content.map(x=>x.text).join('\n'):d.content
  const result=parse(content)
  const items=result?.items
  const output=Array.isArray(items)&&items.every(x=>x?.path)?items.map(x=>[x.path,x.description].filter(Boolean).join('\n')).join('\n\n'):
    typeof content==='string'?content:result?.text||result?.message||''
  return {label,title:String(title),input,output}
}

// Merge streamed tool updates within one execution, keeping the original start order.
export function actions(records:any[]):Entry[]{
  const calls=new Map<string,any>()
  for(const r of records){
    const d=r.data
    if(!d?.toolCallId)continue
    const at=Date.parse(r.createdAt)
    const call=calls.get(d.toolCallId)||{at,id:r.sequence}
    Object.assign(call,d,{end:at,finished:r.kind==='tool.result'})
    calls.set(d.toolCallId,call)
  }
  return [...calls.values()].map(d=>({
    id:d.id,at:d.at,ms:d.finished?d.end-d.at:undefined,lane:2,...toolInfo(d),
    failed:d.ok===false,pending:!d.finished
  }))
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
