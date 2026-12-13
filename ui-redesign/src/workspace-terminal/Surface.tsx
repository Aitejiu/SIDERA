import {useEffect, useLayoutEffect, useRef, useState} from 'react'
import {Terminal} from '@xterm/xterm'
import {FitAddon} from '@xterm/addon-fit'
import {Quote} from 'lucide-react'
import {api, notice, useApp} from '../core'
import '@xterm/xterm/css/xterm.css'
import './terminal.css'
import type {Session} from './WorkspaceTerminal'

const palette = (dark:boolean) => ({
  background: dark ? '#1e2025' : '#ffffff',
  foreground: dark ? '#eeeef0' : '#242427',
  cursor: dark ? '#becbff' : '#394e99',
  selectionBackground: dark ? '#455683' : '#cddaff',
  blue: dark ? '#91baff' : '#28489a',
  green: dark ? '#90d6a7' : '#21653b',
  red: dark ? '#ff9b9b' : '#b2343b',
})

type Props = {
  visible:boolean
  session:Session
  quote:(text:string)=>void
  onExit:()=>void
}

export default function Surface({session,quote,onExit,visible}:Props) {
  const {dark}=useApp()
  const container=useRef<HTMLDivElement>(null)
  const ref=useRef<Terminal|null>(null)
  const cursor=useRef(-1)
  const [selected,select]=useState(false)
  const [status,setStatus]=useState('')
  const exit=useRef(onExit)
  exit.current=onExit

  useLayoutEffect(()=>{
    const el=container.current!
    const term=new Terminal({
      cols:session.cols,rows:session.rows,theme:palette(dark),fontSize:13,
      fontFamily:'Menlo, Monaco, monospace',lineHeight:1.22,scrollback:6000,
      cursorBlink:true,disableStdin:true,minimumContrastRatio:4.5,
    })
    ref.current=term
    term.open(el)
    term.onSelectionChange(()=>select(!!term.getSelection().trim()))
    return ()=>{term.dispose();ref.current=null}
  },[session.terminalId])

  useLayoutEffect(()=>{
    if(!visible)return
    const term=ref.current!,el=container.current!
    const path='workspace-terminals/'+session.terminalId
    const fit=new FitAddon()
    term.loadAddon(fit)
    term.focus()
    let disposed=false,ended=false,repair=true
    let size={cols:session.cols,rows:session.rows}
    let frame=0,resizing=false
    function requestFit(){
      cancelAnimationFrame(frame)
      frame=requestAnimationFrame(async()=>{
        if(disposed||ended||resizing||!el.clientWidth||!el.clientHeight)return
        const dims=fit.proposeDimensions()
        if(!dims)return
        const cols=Math.max(20,Math.min(500,dims.cols))
        const rows=Math.max(5,Math.min(200,dims.rows))
        if(term.cols!==cols||term.rows!==rows)term.resize(cols,rows)
        if(size.cols===cols&&size.rows===rows)return
        resizing=true
        try{
          size=await api(path+'/resize',{cols,rows})
          if(!disposed)requestFit()
        }catch(e:any){
          if(!disposed&&!ended&&e.status!==409)notice(e.message)
        }finally{resizing=false}
      })
    }
    const observer=new ResizeObserver(requestFit)
    observer.observe(el)
    const stream=new EventSource('/api/'+path+'/events?afterSeq='+Math.max(0,cursor.current))
    function finish(message:string){
      ended=true
      stream.close()
      term.options.disableStdin=true
      setStatus(message)
      exit.current()
    }
    stream.onopen=()=>{
      setStatus('')
      term.options.disableStdin=false
      requestFit()
    }
    stream.onerror=()=>{
      if(ended||disposed)return
      repair=true
      term.options.disableStdin=true
      if(stream.readyState===EventSource.CLOSED)finish('终端连接已关闭')
      else setStatus('重新连接中…')
    }
    function receive(message:MessageEvent){
      if(disposed||ended)return
      const e=JSON.parse(message.data)
      // Exit can carry the same cursor as the last output.
      if(e.type==='exit'){
        finish('进程已退出 · '+(e.signal||e.exitCode||0))
        return
      }
      if(e.type==='output'){
        if(e.seq<=cursor.current)return
      }else{
        if(e.type==='resync')term.reset()
        else if(e.seq<=cursor.current)return
        if(!resizing)size={cols:e.cols,rows:e.rows}
        requestFit()
      }
      cursor.current=e.seq
      if(e.data)term.write(e.data)
    }
    for(const type of ['snapshot','resync','output','exit'])stream.addEventListener(type,receive)

    // Keep typed and pasted input in order; never retry a possibly accepted command.
    let writes=Promise.resolve()
    const listener=term.onData(data=>{
      if(!data||ended||disposed)return
      const first=repair
      repair=false
      writes=writes.then(async()=>{
        if(ended)return
        await api(path+'/input',{data,repairBracketedPaste:first||undefined})
      }).catch(e=>{repair=true;if(!disposed)notice(e.message)})
    })
    return ()=>{
      disposed=true
      observer.disconnect()
      cancelAnimationFrame(frame)
      stream.close()
      listener.dispose()
      fit.dispose()
      term.options.disableStdin=true
    }
  },[session.terminalId,visible])
  useEffect(()=>{if(ref.current)ref.current.options.theme=palette(dark)},[dark])
  return <div className="ptySurface">
    <div ref={container} className="ptyHost"/>
    {status&&<small className="ptyStatus" role="status">{status}</small>}
    {selected&&<button className="ptyQuote" onMouseDown={e=>e.preventDefault()} onClick={()=>{
      const text=ref.current?.getSelection()
      if(text?.trim()){quote(text);ref.current?.clearSelection()}
    }}><Quote/>引用到对话</button>}
  </div>
}
