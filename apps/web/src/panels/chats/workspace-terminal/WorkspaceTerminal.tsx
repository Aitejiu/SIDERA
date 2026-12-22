import {createContext,lazy,Suspense,useContext,useEffect,useLayoutEffect,useRef,useState} from 'react'
import {ChevronDown,ExternalLink,Minus,Plus,Terminal,X} from 'lucide-react'
import {api,base,Icon,notice,Pick,run,saved,useApp} from '../../../shared/core'
import './panel.css'

const Surface=lazy(()=>import('./Surface'))
export type Session={
  terminalId:string
  title:string
  cwd:string
  cols:number
  rows:number
  status:'running'|'exited'
}
export const terminalFont='"MesloLGS NF", "Hack Nerd Font Mono", "Hack Nerd Font", "JetBrainsMono Nerd Font", "FiraCode Nerd Font", "Symbols Nerd Font Mono", "SF Mono", Menlo, Monaco, monospace'
const remembered=new Map<string,{id:string,open:boolean}>()
const nativeKey='sidera.open-in-terminal.choice'

function useTerminals(reveal:()=>void,hidden:boolean){
  const {current,project}=useApp()
  const chat=current?.directory?current.chatId:''
  const path='chats/'+chat+'/terminals'
  const [items,setItems]=useState<Session[]>([])
  const [id,select]=useState(remembered.get(chat)?.id||'')
  const [open,show]=useState(!!remembered.get(chat)?.open)
  const [mounted,mount]=useState(open)
  const [busy,setBusy]=useState(false)
  const [native,prefer]=useState(()=>localStorage.getItem(nativeKey)||'')
  const [height,H]=saved('workspace-terminal-height',260)
  const [quotes,setQuotes]=useState<string[]>([])
  const version=useRef(0)
  const active=items.find(x=>x.terminalId===id)||items.find(x=>x.status==='running')||items[0]
  const running=items.some(x=>x.status==='running')
  const visible=open&&!hidden&&!project

  function rememberNative(appId:string){
    prefer(appId)
    localStorage.setItem(nativeKey,appId)
  }
  async function list(){
    const key=++version.current
    const {items:next}=await api(path)
    if(version.current===key)setItems(next)
    return next as Session[]
  }
  useEffect(()=>{
    if(!chat)return
    run(list)
    return ()=>{version.current++}
  },[chat,current?.directory])
  useEffect(()=>{
    if(chat)remembered.set(chat,{id,open})
  },[chat,id,open])
  useEffect(()=>{
    if(!chat||busy||!running||visible&&items.length===1)return
    // Only the visible tab owns an SSE connection; check detached shells for exit.
    const timer=setInterval(()=>{if(!document.hidden)list().catch(()=>{})},5000)
    return ()=>clearInterval(timer)
  },[chat,busy,running,visible,items.length])

  async function create(){
    const panel=document.querySelector<HTMLElement>('.conversation .ptyPanel')
    const width=panel?.clientWidth||document.querySelector('.conversation')?.clientWidth||innerWidth
    const ctx=document.createElement('canvas').getContext('2d')!
    ctx.font='13px '+terminalFont
    const metrics=ctx.measureText('W')
    const ratio=window.devicePixelRatio
    // Match xterm's device pixel rounding before applying its line height.
    const cellHeight=Math.floor(Math.ceil((metrics.fontBoundingBoxAscent+metrics.fontBoundingBoxDescent)*ratio)*1.22)/ratio
    // Exclude the panel header, surface padding and xterm scrollbar before the first prompt.
    const cols=Math.max(20,Math.min(500,Math.floor((width-30)/metrics.width)))
    const rows=Math.max(5,Math.min(200,Math.floor(((panel?.clientHeight||estimateHeight(height))-50)/cellHeight)))
    const session:Session=await api(path,{cols,rows})
    version.current++
    setItems(old=>[...old.filter(x=>x.terminalId!==session.terminalId),session])
    select(session.terminalId)
  }
  function mutate(fn:()=>Promise<void>){
    if(busy)return
    setBusy(true)
    run(async()=>{try{await fn()}finally{setBusy(false)}})
  }
  function toggle(){
    if(!chat||project)return
    if(visible){show(false);return}
    reveal()
    mount(true)
    show(true)
    mutate(async()=>{
      const sessions=await list()
      if(!sessions.length)await create()
    })
  }
  function terminate(session:Session){
    mutate(async()=>{
      try{await api('workspace-terminals/'+session.terminalId,undefined,'DELETE')}
      catch(e:any){if(e.status!==404)throw e}
      version.current++
      const remaining=items.filter(x=>x.terminalId!==session.terminalId)
      setItems(remaining)
      if(!remaining.length)show(false)
      if(active===session)select(remaining.at(-1)?.terminalId||'')
    })
  }
  useEffect(()=>{
    if(!chat||project)return
    function shortcut(e:KeyboardEvent){
      if(e.key!=='`'&&e.code!=='Backquote'||!e.ctrlKey||e.metaKey||e.altKey||e.shiftKey||e.isComposing)return
      if(document.querySelector('.modal,.popup,.drawer.immersive'))return
      e.preventDefault()
      e.stopPropagation()
      if(!e.repeat)toggle()
    }
    window.addEventListener('keydown',shortcut,true)
    return ()=>window.removeEventListener('keydown',shortcut,true)
  })
  return {height,H,chat,mounted,items,select,active,toggle,visible,running,busy,terminate,
    native,rememberNative,quotes,setQuotes,add:()=>mutate(create),refresh:()=>run(list)}
}

const Context=createContext<ReturnType<typeof useTerminals>|null>(null)
export const useTerminal=()=>useContext(Context)!
export function TerminalProvider({children,reveal,hidden}){
  const state=useTerminals(reveal,hidden)
  return <Context.Provider value={state}>{children}</Context.Provider>
}
export function TerminalTrigger(){
  const t=useTerminal()
  if(!t.chat)return null
  return <button aria-label="工作区终端" className="ptyTrigger" title="工作区终端 · Ctrl + `" aria-pressed={t.visible}
    onClick={t.toggle}><Terminal/>{t.running&&<i aria-label="终端运行中"/>}</button>
}

function NativeLauncher(){
  const {apps}=useApp()
  const {chat,native,rememberNative}=useTerminal()
  const choices=apps.filter(x=>x.kind==='terminal'&&x.available)
  const preferred=choices.find(x=>x.id===native)||choices[0]
  if(!preferred)return null
  const launch=appId=>run(async()=>{
    await api('chats/'+chat+'/workspace/open-local',{appId})
    rememberNative(appId)
  })
  const label='在 '+preferred.name+' 打开'
  return <div className="line ptyNative">
    <button title={label} aria-label={label} onClick={()=>launch(preferred.id)}><ExternalLink/><span>{label}</span></button>
    <Pick label="选择外部终端" width={184} button={<button aria-label="选择外部终端" title="选择外部终端"><ChevronDown/></button>}
      options={choices.map(x=>({id:x.id,label:x.name,icon:<Terminal/>}))} value={preferred.id} on={launch}/>
  </div>
}

// Before the panel mounts, estimate the initial PTY size from the viewport.
function estimateHeight(height:number){
  return innerWidth<=600?Math.min(innerHeight*46/100,380,Math.max(180,height))
    :Math.max(180,Math.min(560,innerHeight*60/100,height))
}
export function TerminalDrawer({branch}){
  const t=useTerminal()
  const {current}=useApp()
  const panel=useRef<HTMLElement>(null)
  const [{min,max},setBounds]=useState({min:180,max:560})
  useLayoutEffect(()=>{
    if(!t.visible||!panel.current)return
    const style=getComputedStyle(panel.current)
    function measure(){
      const min=parseFloat(style.minHeight)
      setBounds({min,max:Math.max(min,parseFloat(style.maxHeight))})
    }
    measure()
    window.addEventListener('resize',measure)
    window.visualViewport?.addEventListener('resize',measure)
    return ()=>{
      window.removeEventListener('resize',measure)
      window.visualViewport?.removeEventListener('resize',measure)
    }
  },[t.visible])
  const clamp=(v:number)=>Math.max(min,Math.min(max,v))
  const height=clamp(t.height)
  const tabs=useRef<HTMLDivElement>(null)
  const active=t.active
  useEffect(()=>{
    if(t.visible)tabs.current?.querySelector('[aria-selected=true]')?.scrollIntoView({block:'nearest',inline:'nearest'})
  },[t.visible,active?.terminalId])
  if(!t.chat||!t.mounted)return null
  function quote(text:string){
    const field=document.querySelector<HTMLTextAreaElement>('.conversation .compose textarea')
    if(!field||field.disabled){notice('当前无法引用到对话');return}
    const label=active.cwd===current.directory&&branch||base(active.cwd)
    t.setQuotes(xs=>[...xs,'[终端 · '+label+']\n'+text])
    field.focus()
  }
  return <section ref={panel} hidden={!t.visible} className="ptyPanel" aria-label="工作区交互终端" style={{height}}>
    <div className="ptyGrip" role="separator" aria-label="调整终端高度" tabIndex={0} aria-orientation="horizontal"
      aria-valuemin={min} aria-valuemax={max} aria-valuenow={height}
      onPointerDown={e=>e.currentTarget.setPointerCapture(e.pointerId)}
      onPointerMove={e=>{if(e.currentTarget.hasPointerCapture(e.pointerId))t.H(clamp(panel.current!.getBoundingClientRect().bottom-e.clientY))}}
      onKeyDown={e=>{if(['ArrowUp','ArrowDown'].includes(e.key)){e.preventDefault();t.H(clamp(height+(e.key==='ArrowUp'?20:-20)))}}}/>
    <div className="ptyBar line">
      <div className="ptyTabs line" role="tablist" ref={tabs}>
        {t.items.map(s=><div className="ptyTab line" key={s.terminalId} data-active={active===s}>
          <button role="tab" aria-selected={active===s} title={s.cwd} onClick={()=>t.select(s.terminalId)}>
            <Terminal/>{s.title}{s.status==='exited'&&<small>已退出</small>}
          </button>
          <Icon i={X} label={'关闭 '+s.title} disabled={t.busy} doIt={()=>t.terminate(s)}/>
        </div>)}
      </div>
      <Icon i={Plus} label="新建终端" disabled={t.busy||t.items.filter(x=>x.status==='running').length>=8} doIt={t.add}/>
      <div className="grow"/>
      <NativeLauncher/>
      <Icon i={Minus} label="收起终端" doIt={t.toggle}/>
    </div>
    {active?<Suspense fallback={<small>连接中…</small>}>
      <Surface visible={t.visible} key={active.terminalId} session={active} quote={quote} onExit={t.refresh}/>
    </Suspense>:<small>{t.busy?'连接中…':'暂无终端会话'}</small>}
  </section>
}
