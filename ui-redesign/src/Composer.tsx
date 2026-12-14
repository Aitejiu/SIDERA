import {askConfirm} from './core'
import {ShareCard} from './task-space/Sharing'
import {useShareDraft,compose,parseShare,stage,visibleText} from './task-space/shareText'
import {useTerminal} from './workspace-terminal/WorkspaceTerminal'
import { useState, useEffect, useRef } from 'react';
import { ArrowUp, ArrowDown, AtSign, Terminal, Plus, Command, WandSparkles, SquarePen, Shrink, Paperclip, FolderOpen, ShieldCheck, ChevronDown, ListChecks, Square, X, Brain, FilePlus, Check, Pencil, CornerUpLeft, FileCode, Orbit, GitBranch, Layers, Bug, GitCompare, ListTodo } from 'lucide-react';
import { SearchBox,api, id, run, by, active, base, matches, Icon, Pop, Options, Pick, Avatar, Field, useApp, useGet, modes, permissions } from './core';
import { Todo } from './Chat';
import { useTree } from './Drawer';
export function Composer({
  data,
  draft,
  write,
  editDir,attach,setAttach,
  dir,
  reload,
  bottom,
  jump
}: any) {
  const {
    current: c,work,
    roles,
    rt,
    res,
    configs,
    seed,
    refresh,
    go,
    fresh
  } = useApp();
  const {quotes,setQuotes}=useTerminal()
  const [rid, R] = useState(c?.roleId || seed.roleId || roles.find(active)?.roleId),
    role = by(roles, 'roleId', rid),
    cfg = by(configs, 'runtimeConfigId', role?.runtimeConfigId),
    runtime = by(rt, 'runtimeId', cfg?.runtimeId);
  const [settings, S] = useState(c?.settings || {}),
    model = settings.model || cfg?.model,
    variant = settings.thinking?.variant || cfg?.thinking?.variant || model?.variant,
    perm = settings.permissionMode || role?.permissionMode || runtime?.capabilities.permissionModes?.constraints?.defaultMode;
  const {
      data: auth
    } = useGet(runtime && 'runtimes/' + runtime.runtimeId + '/auth-status'),
    models = auth?.models || [],
    selected = by(models, 'modelId', model?.modelId);
  const [panel, P] = useState(''),
    [expanded, E] = useState(false),
    [file, F] = useState<File>(),
    [busy, wait] = useState(false),
    field = useRef<HTMLTextAreaElement>(null),
    upload = useRef<HTMLInputElement>(null);
  const k = c?.chatId,
    p = 'chats/' + k,
    t = c?.todoSummary,
    usage = data.records.findLast(x => x.data?.contextWindow)?.data;
  const card=useShareDraft(k)
  useEffect(()=>{if(card)field.current?.focus()},[card])
  const queue = data.inputs.filter(x => ['queued', 'pending', 'submitted'].includes(x.status)),
    running = data.inputs.some(x => ['running', 'accepted', 'dispatching', 'waiting_approval'].includes(x.status));
  const skills = res.filter(x => x.kind === 'skill' && by(role?.resources || [], 'resourceId', x.resourceId));
  const props = name => ({
    open: panel === name,
    on: (yes: boolean) => P(yes?name:'')
  });
  const tree = useTree(panel === '@' || panel === 'ref' ? dir : '', k, true);
  const files = tree.filter(x => x.kind === 'file'&&x.referenceable!==false);
  const commands = new Map<string, [any,string]>([
    ['/new',[SquarePen,'新建对话']], ['/compact',[Shrink,'压缩上下文']],
    ['/model',[Brain,'切换模型']], ['/permission',[ShieldCheck,'权限模式']]
  ])
  if(!k||draft.trim()&&!draft.startsWith('/'))commands.delete('/compact')
  const slash = [...commands.keys(), ...skills.map(x => '/' + x.name)];
  const shell = !card&&draft.startsWith('!');
  const [fileQuery,query]=useState('')
  const [index,indexSet]=useState(0)
  const currentBranch=Object.values<any>(work).find(x=>x.workspaceDirectory===dir)?.git?.branch
  function type(s) {
    write(s);indexSet(0);
    P(/(?:^|\s)@\S*$/.test(s) ? '@' : /^\/\S*$/.test(s) ? '/' : '');
  }
  function insert(s) {
    field.current?.focus();
    type(s);
  }
  const suggestions = panel === '@' ? files.map(x => '@' + x.path).filter(x => matches(draft.split('@').at(-1), x)) : panel === '/' ? slash.filter(x => !draft.startsWith('/') || matches(draft.slice(1), x, commands.get(x)?.[1])) : [];
  function choose(s) {
    if(s==='/compact'&&draft.trim()&&!draft.startsWith('/')){P('');return}
    if (s === '/new') {
      write('');
      fresh(rid, dir);
      P('');
    } else if (['/model', '/permission'].includes(s)) {
      if(draft.startsWith('/'))write('');
      P(s.slice(1));
    } else if(panel==='@'){
      setAttach(old=>[...new Set([...old,s.slice(1)])])
      insert(draft.slice(0,draft.lastIndexOf('@')))
    } else insert(s+' '+(draft.startsWith('/')?'':draft));
  }
  function adjust(patch) {
    P('');
    run(async () => {
      if (k) {
        await api(p + '/settings', {
          expectedRevision: c.revision,
          ...patch
        }, 'PUT');
        await refresh();
      }
      S({
        ...settings,
        ...patch
      });
    });
  }
  async function send() {
    if (busy || (!draft.trim()&&!quotes.length&&!card) || (shell && (attach.length||quotes.length))) return;
    const text = draft.trim();
    if (!card&&['/new', '/model', '/permission'].includes(text)) {
      choose(text);
      return;
    }
    wait(true);
    P('');
    let chat = c;
    try {
      if (!chat) {
        chat = await api('chats', {
          roleId: rid,
          directory: dir || undefined,
          topic:seed.tag?.main||undefined,subtopic:seed.tag?.sub||undefined,
          permissionMode: settings.permissionMode,
          parentChatId: seed.parentChatId
        });
        if (settings.model || settings.thinking) await api('chats/' + chat.chatId + '/settings', {
          ...settings,
          expectedRevision: chat.revision
        }, 'PUT');
      }
      const url = 'chats/' + chat.chatId;
      if (shell) await api(url + '/shell-commands', {
        commandId: id(),
        command: text.slice(1).trim()
      });else if (!card&&text === '/compact') await api(url + '/compact', {
        operationId: id()
      });else {
        const attachmentIds = file ? [(await api(url + '/attachments', file)).attachmentId] : undefined;
        const refs = [...text.matchAll(/(?:^|\s)@([\w./-]+)(?::(\d+)(?:-(\d+))?)?/g)].map(m => ({
          path: m[1],
          startLine: m[2] ? Number(m[2]) : undefined,
          endLine: m[3] ? Number(m[3]) : undefined
        }));
        for(const path of attach){
          const match=path.match(/^(.*):(\d+)$/)
          refs.push({path:match?match[1]:path,startLine:match?+match[2]:undefined,endLine:match?+match[2]:undefined})
        }
        await api(url + '/inputs', {
          inputId: id(),
          kind: 'message',
          text: compose(card?.envelope,[text,...attach.map(s=>'@'+s),...quotes].filter(Boolean).join('\n')),
          attachmentIds,
          projectRefs: refs.length && dir ? refs : undefined
        });
        if(card)stage(k)
        setQuotes([]);
      }
      write('');
      F(undefined);setAttach([]);
      await refresh();
      if (!k) go(url);else {
        reload();
        jump();
      }
    } finally {
      wait(false);
    }
  }
  useEffect(() => {
    const hide = e => {
      if (!e.target.closest('.compose,.popup')) P('');
    };
    document.addEventListener('pointerdown', hide);
    return () => document.removeEventListener('pointerdown', hide);
  }, []);
  useEffect(()=>{document.querySelector<HTMLElement>('.suggest [aria-selected=true]')?.scrollIntoView({block:'nearest'})},[index])
  return <div className={'foot ' + (k ? '' : 'new scroll')}>

 {!k&&<div className="welcome"><Orbit/><h1>从哪里开始？</h1>
 <button onClick={editDir}><FolderOpen/>{base(dir)||'选择工作目录'}{currentBranch&&<><GitBranch/>{currentBranch}</>}<ChevronDown/></button>
 {(seed.tag?.main||seed.tag?.sub||seed.tag?.branch)&&<small>{[seed.tag.main||base(dir),seed.tag.sub||seed.tag.branch].filter(Boolean).join(' / ')}</small>}</div>}
 {k&&<div className="jumpSpace">{bottom&&!panel&&<button onClick={jump}><ArrowDown/>最新消息</button>}</div>}
 <div className={'compose '+(shell?'shellMode':'')}>
 {t&&<div className="dock"><button aria-expanded={expanded} onClick={()=>E(!expanded)}><ListChecks/><b>{t.completed}/{t.total}</b><progress value={t.completed} max={t.total}/><span className="cut grow">{t.activeText||'待办事项'}</span><ChevronDown/></button>{expanded&&<Todo todo={t}/>}</div>}
 {queue.length>0&&<div className="queue scroll">{queue.map(x=><Queue key={x.inputId} {...{x,p,reload}} current={data.inputs.find(v=>['running','accepted','dispatching'].includes(v.status))}/>)}</div>}

 {panel==='ref'&&<div className="suggest scroll fileSuggest">
 <div onKeyDown={e=>{if(e.key==='Escape'){e.stopPropagation();P('');field.current?.focus()}}}>
 <FilePicker {...{files,dir,attach,setAttach,fileQuery,query,editDir}} finish={()=>{P('');field.current?.focus()}}/></div></div>}
 {['@','/'].includes(panel)&&<div className="suggest scroll" role="listbox">

 {panel==='@'&&<small>工作区文件</small>}
 {suggestions.length?suggestions.map((x,i)=>{
  const fileMode=panel==='@'
  const skill=!fileMode&&!commands.has(x)
  const [I,name]=fileMode?[FileCode,x.slice(1)]:commands.get(x)||[WandSparkles,x.slice(1)]
  const describe=skill?skills.find(s=>'/'+s.name===x)?.description:''
  return <div key={x} className="commandChoice">
    {!fileMode&&(i===0||skill&&commands.has(suggestions[i-1]))&&<small>{skill?'已挂载技能':'快捷命令'}</small>}
    <button role="option" aria-selected={index===i} onClick={()=>choose(x)}><I/>
      <span className="grow cut">{name}{describe&&<small className="cut">{describe}</small>}</span>
      {!fileMode&&<code>{x}</code>}
    </button>
  </div>
 }):!dir&&panel==='@'?<button onClick={()=>{P('');editDir()}}><FolderOpen/>选择工作区</button>:<small>没有匹配项</small>}</div>}
 {card&&<ShareCard card={card} remove={()=>stage(k)}/>}
 <div className="refs line wrap">{quotes.map((text,i)=><button key={i} className="chip terminalRef" title={text} aria-label="移除终端引用" onClick={()=>setQuotes(old=>old.filter((_,j)=>j!==i))}><Terminal/><span className="cut">{text.split('\n').slice(1).join(' ').trim()}</span><X/></button>)}{attach.map((v,i)=><button className="chip" key={i} aria-label={'移除 '+v} title={v} onClick={()=>setAttach(attach.filter(x=>x!==v))}><FileCode/>{base(v)}<X/></button>)}{file&&<button onClick={()=>F(undefined)}>{file.name}<X/></button>}</div>
 {shell&&<small><Terminal/> {attach.length||quotes.length?'请先移除引用 · ':''}Shell · {base(dir)||'未绑定工作目录'}</small>}
  <textarea ref={field} onFocus={() => {
        if (!['@', '/'].includes(panel)) P('');
      }} value={draft} disabled={busy} placeholder={shell ? '输入命令' : '给 ' + (role?.name || '智能体') + ' 发消息…'} onChange={e => type(e.target.value)} onKeyDown={e => {
        if(e.key==='Escape'){P('');e.stopPropagation();return}
        if(e.nativeEvent.isComposing)return
        if(suggestions.length&&['ArrowUp','ArrowDown'].includes(e.key)){e.preventDefault();indexSet((index+(e.key==='ArrowDown'?1:-1)+suggestions.length)%suggestions.length);return}
        if(e.key==='ArrowUp'&&!draft&&!card){
          const last=data.inputs.findLast(x=>x.kind==='message')
          if(last){
           e.preventDefault()
           const prev=parseShare(last.text)
           if(prev)stage(k,prev.envelope)
           write(prev?.note??visibleText(last.text))
          }
          return
        }
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          if (suggestions.length) choose(suggestions[index]||suggestions[0]);else run(send);
        }
      }} />
 <input hidden type="file" ref={upload} accept="image/png" onChange={e => F(e.target.files?.[0])} />
 <div className="toolbar line">
 <div className="composeTools">
 <Pop {...props('+')} button={<button aria-label="添加附件或引用" title="添加内容"><Plus/></button>}>{close=><>
 <button onClick={()=>{close();upload.current?.click()}}><Paperclip/>上传附件</button>
 <button onClick={()=>{query('');P('ref')}}><FilePlus/>添加工作区文件</button>
 <button onClick={()=>{close();editDir()}}><FolderOpen/>{dir?'切换工作区':'选择工作区'}</button>
 </>}</Pop>
 <Icon i={AtSign} label="提及文件" doIt={() => insert(draft + (draft ? ' ' : '') + '@')} /><Icon i={Command} label="技能与命令" aria-expanded={panel==='/'} className={panel==='/'?'on':''} doIt={()=>{
          field.current?.focus();indexSet(0);P(panel==='/'?'':'/')
        }} /><Icon i={Terminal} label="Shell 模式" className={shell ? 'on' : ''} doIt={() => insert(shell ? draft.slice(1) : '!' + draft)} />
 <div className="divide"/><Pop {...props('role')} button={<button aria-label="切换智能体" title={role?.name}><Avatar role={role} /><span className="cut roleName">{role?.name}</span><ChevronDown /></button>}>{close => <Options options={roles.filter(active).map(x => ({
            id: x.roleId,
            label: x.name,
            hint: x.description,
            icon: <Avatar role={x} />
          }))} value={rid} close={close} on={r => run(async () => {
            if (k) {
              await api(p + '/role', {
                operationId: id(),
                roleId: r,
                expectedRevision: c.revision
              });
              await refresh();
            }
            R(r);
            S({});
          })} />}</Pop>
 </div>
 <div className="composeSettings">
 <Pop {...props('model')} width={345} button={<button aria-label="选择模型" title={model?.modelId}><span className="cut">{model?.modelId || '默认模型'}{variant ? ' · ' + variant : ''}</span><ChevronDown /></button>}>{() => <ModelList {...{
            models,
            selected,
            variant,
            adjust
          }} />}</Pop>
 <Pop {...props('permission')} button={<button aria-label="权限模式"><ShieldCheck />{permissions[perm] || '默认'}</button>}>{() => modes(runtime).map(o => <button key={o.id} disabled={o.disabled} aria-pressed={o.id === perm} onClick={() => adjust({
            permissionMode: o.id
          })}><span className="grow">{o.label}</span>{o.id===perm&&<Check/>}{o.disabled && <small>不可用</small>}</button>)}</Pop>
 <div className="grow" />{usage && <Pop {...props('usage')} button={<button title="上下文占用" aria-label="上下文占用"><span className="meter" style={{background:"conic-gradient(var(--accent) "+100*usage.contextTokens/usage.contextWindow+"%,var(--edge) 0)"}}/></button>}>{close => <div className="usagePop">
 <div className="line"><b className="grow">上下文占用</b>{Math.round(100*usage.contextTokens/usage.contextWindow)}%</div>
 <progress value={usage.contextTokens} max={usage.contextWindow}/>
 <small>{usage.contextTokens.toLocaleString('en-US')} / {usage.contextWindow.toLocaleString('en-US')} tokens</small>
 <button onClick={() => {close();insert('/compact ')}}><Shrink/>压缩上下文 <kbd>/compact</kbd></button></div>}</Pop>}
 {running && <Icon label="停止执行" i={Square} doIt={() => run(async () => {
          await api(p + '/stop', {
            operationId: id()
          });
          reload();
        })} />}
 <Icon i={ArrowUp} className="primary send" label={running ? '排队发送' : '发送'} disabled={busy || (!draft.trim()&&!quotes.length&&!card) || !rid || (shell&&(attach.length>0||quotes.length>0))} doIt={() => run(send)} /></div></div>
 </div>
 {!k&&<div className="ideas">{[[Layers,'梳理项目架构'],[GitCompare,'审查近期改动'],[Bug,'定位测试失败'],[ListTodo,'制定实施计划']].map(([I,s]:any)=><button key={s} onClick={()=>insert(s)}><I/>{s}</button>)}</div>}
 </div>;
}
function Queue({x,p,reload,current}:any){
 const card=parseShare(x.text)
 const [editing,E]=useState(false),[value,V]=useState(card?.note??visibleText(x.text))
 const act=(suffix,body,method='POST')=>run(async()=>{await api(p+'/inputs/'+x.inputId+suffix,body,method);E(false);reload()})
 return <div className="line"><small>排队中</small>{editing?<><input value={value} onChange={e=>V(e.target.value)}/><Icon label="保存" i={Check} doIt={()=>act('',{expectedRevision:x.revision,text:compose(card?.envelope,value)},'PATCH')}/><Icon label="取消" i={X} doIt={()=>E(false)}/></>:<><span className="cut grow">{visibleText(x.text)}</span>
 {current&&<button onClick={async()=>{if(await askConfirm({title:'打断当前执行并立即发送？',description:'当前正在运行的回合将被中止，并立刻提交你刚输入的新指令。',action:'打断并发送'}))act('/interrupt-and-send',{operationId:id(),expectedCurrentInputId:current.inputId})}}>打断并发送</button>}
 <Icon label="编辑" i={Pencil} doIt={()=>E(true)}/><Icon label="撤回" i={CornerUpLeft} doIt={()=>act('/withdraw',{expectedRevision:x.revision})}/></>}</div>
}
function ModelList({
  models,
  selected,
  variant,
  adjust
}: any) {
  const [q,Q]=useState('');
  return <><div className="line wrap"><Brain />{['', ...(selected?.efforts || [])].map(v => <button key={v} aria-pressed={v === (variant || '')} onClick={() => adjust({
        thinking: v ? {
          variant: v
        } : null
      })}>{v || '默认'}</button>)}</div><input aria-label="搜索模型" placeholder="搜索模型" value={q} onChange={e => Q(e.target.value)} />{models.filter(m => matches(q, m.modelId, m.displayName)).map(m => <button key={m.providerId + m.modelId} aria-pressed={m === selected} onClick={() => adjust({
      model: {
        modelId: m.modelId,
        providerId: m.providerId
      },
      thinking: null
    })}>{m.displayName||m.modelId}{m===selected&&<Check/>}</button>)}</>;
}

function FilePicker({files,dir,attach,setAttach,fileQuery,query,editDir,finish}:any){
 const [index,I]=useState(0)
 const results=files.filter(x=>matches(fileQuery,x.path)).slice(0,80)
 function toggle(path){
  setAttach(old=>old.includes(path)?old.filter(x=>x!==path):[...old,path])
 }
 if(!dir)return <button onClick={()=>{finish();editDir()}}><FolderOpen/>选择工作区</button>
 return <div onKeyDown={e=>{
 if(!results.length)return
 if(e.key==='Enter'&&e.target instanceof HTMLInputElement&&!e.nativeEvent.isComposing){e.preventDefault();toggle(results[index].path)}
 if(['ArrowUp','ArrowDown'].includes(e.key)){e.preventDefault();const next=(index+(e.key==='ArrowUp'?-1:1)+results.length)%results.length;I(next);e.currentTarget.querySelectorAll('.results button')[next]?.scrollIntoView({block:'nearest'})}
 }}>
 <div className="line"><input autoFocus aria-label="搜索工作区文件" placeholder="按文件名或路径搜索" value={fileQuery} onChange={e=>{I(0);query(e.target.value)}}/><button onClick={finish}>完成</button></div>
 <div className="results scroll">{results.map((x,i)=><button key={x.path} className={index===i?'on':''} aria-pressed={attach.includes(x.path)} onClick={()=>toggle(x.path)}><FileCode/><span className="grow">{base(x.path)}<small>{x.path}</small></span>{attach.includes(x.path)&&<Check/>}</button>)}{!results.length&&<small>没有匹配文件</small>}</div></div>
}
