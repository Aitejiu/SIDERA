import {useEffect, useLayoutEffect, useRef, useState} from 'react'
import {Terminal} from '@xterm/xterm'
import {FitAddon} from '@xterm/addon-fit'
import {Quote} from 'lucide-react'
import {api, apiUrl, notice, useApp} from '../../../shared/core'
import '@xterm/xterm/css/xterm.css'
import './terminal.css'
import {terminalFont,type Session} from './WorkspaceTerminal'

const cube=[0,95,135,175,215,255]
const ansiCube=Array.from({length:216},(_,i)=>
  [cube[Math.floor(i/36)],cube[Math.floor(i/6)%6],cube[i%6]].reduce((hex,v)=>hex+v.toString(16).padStart(2,'0'),'#'))
// Keep the same indexed color for Powerline backgrounds and their separator glyphs.
const lightGrays=[
  '#e6e9f0','#e7eaf1','#e8ebf2','#e9ecf2','#eaedf3','#ebeef4','#edeff4','#eef0f5','#eff1f6',
  '#4b5262','#4e5565','#515868','#545b6b','#575e6e','#5a6171','#5c6373','#5e6575',
  '#363b47','#323743','#2f333e','#2b2f39','#272b34','#23262e','#1f2229'
]
const darkGrays=[
  '#15171b','#191b20','#1d2026','#21242b','#252830','#292c35','#2d3039','#363a44','#454954',
  '#626672','#767b86','#858995','#9499a6','#a0a5b1','#aaafbb','#b5bac6','#c0c4ce',
  '#c9cdd6','#d0d4dd','#d7dbe3','#dee1e9','#e4e7ef','#eceef5','#f4f6fa'
]
const palette = (dark:boolean) => ({
  background: dark ? '#1e2025' : '#ffffff',
  foreground: dark ? '#eeeef0' : '#242427',
  cursor: dark ? '#becbff' : '#394e99',
  selectionBackground: dark ? '#455683' : '#cddaff',
  black: dark ? '#18191d' : '#24262c',
  red: dark ? '#ff9b9b' : '#b2343b',
  green: dark ? '#90d6a7' : '#21653b',
  yellow: dark ? '#e7c57b' : '#855909',
  blue: dark ? '#91baff' : '#28489a',
  magenta: dark ? '#cea3f3' : '#844293',
  cyan: dark ? '#80d0da' : '#176471',
  white: dark ? '#d6d8de' : '#555c69',
  brightBlack: dark ? '#9296a2' : '#606774',
  brightRed: dark ? '#ffbaba' : '#bf2939',
  brightGreen: dark ? '#a4e8ba' : '#14723d',
  brightYellow: dark ? '#ffdf98' : '#915c00',
  brightBlue: dark ? '#abcaff' : '#3558b8',
  brightMagenta: dark ? '#e4bcff' : '#9342a0',
  brightCyan: dark ? '#9be6eb' : '#006877',
  brightWhite: dark ? '#ffffff' : '#1f2229',
  extendedAnsi: ansiCube.concat(dark?darkGrays:lightGrays)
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
      fontFamily:terminalFont,lineHeight:1.22,scrollback:6000,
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
    const stream=new EventSource(apiUrl(path+'/events?afterSeq='+Math.max(0,cursor.current)))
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
