import {Terminal,Folder,Code2,ArrowUpRight,Ellipsis} from 'lucide-react'
import {PathTag,Empty} from './core'
import {useEffect,useLayoutEffect,useRef,useState} from 'react'
import {createPortal} from 'react-dom'
import {api,copyText as copyToClipboard,Modal,notice,run,useApp} from './core'

type Menu={items:any[][],trigger:HTMLElement,x:number,y:number}
let press:number,held:HTMLElement|undefined
function cancel(){clearTimeout(press)}
function show(el:HTMLElement,x:number,y:number,items:any[][]){
 cancel()
 const trigger=el.matches('button,[tabindex="0"]')?el:el.querySelector<HTMLElement>('button')||el
 window.dispatchEvent(new CustomEvent<Menu>('sidera-menu',{detail:{trigger,x,y,items}}))
}
export function RowMenu({options,label}:{options:any[],label:string}){
 const {onContextMenu,onKeyDown}=contextMenu(options)
 return <button type="button" className="icon rowMore" aria-label={label} title={label} aria-haspopup="menu"
  onContextMenu={onContextMenu} onKeyDown={onKeyDown} onPointerDown={e=>e.stopPropagation()}
  onClick={e=>{
   e.stopPropagation()
   const r=e.currentTarget.getBoundingClientRect()
   show(e.currentTarget,r.right,r.bottom,options.filter(Boolean))
  }}><Ellipsis/></button>
}
export function contextMenu(options:any[]){
 const items=options.filter(Boolean)
 if(!items.length)return {}
 return {
  'aria-haspopup':'menu' as const,
  onContextMenu(e){
   if(e.target.closest('input,textarea'))return
   e.preventDefault();e.stopPropagation()
   show(e.currentTarget,e.clientX,e.clientY,items)
  },
  onKeyDown(e){
   if(e.key!=='ContextMenu'&&!(e.shiftKey&&e.key==='F10'))return
   e.preventDefault();e.stopPropagation()
   const r=e.target.getBoundingClientRect()
   show(e.currentTarget,r.left+16,r.bottom,items)
  },
  onPointerDown(e){
   held=undefined
   if(e.pointerType==='mouse'||e.target.closest('input,textarea'))return
   const {currentTarget:el,clientX:x,clientY:y}=e
   cancel()
   press=window.setTimeout(()=>{held=el;show(el,x,y,items)},500)
  },
  onPointerMove:e=>{if(e.pointerType!=='mouse'&&Math.hypot(e.movementX,e.movementY)>3)cancel()},
  onPointerUp:cancel,onPointerCancel:cancel,
  onClickCapture(e){
   if(held===e.currentTarget){e.preventDefault();e.stopPropagation();held=undefined}
  }
 }
}
export function ContextHost(){
 const [menu,set]=useState<Menu>()
 const ref=useRef<HTMLDivElement>(null)
 useEffect(()=>{
  const open=e=>set(e.detail)
  window.addEventListener('sidera-menu',open)
  return ()=>window.removeEventListener('sidera-menu',open)
 },[])
 function close(){set(undefined);menu?.trigger.focus({preventScroll:true})}
 useLayoutEffect(()=>{
  const box=ref.current
  if(!menu||!box)return
  const {x,y}=menu
  const fit=(p,n,max)=>Math.max(12,p+n+12>max?p-n:p)
  box.style.left=fit(x,box.offsetWidth,innerWidth)+'px'
  box.style.top=fit(y,box.offsetHeight,innerHeight)+'px'
  const buttons=Array.from(box.querySelectorAll('button'))
  function focus(i:number){
   const el=buttons[(i+buttons.length)%buttons.length]
   el.focus({preventScroll:true});el.scrollIntoView({block:'nearest'})
  }
  focus(0)
  function key(e:KeyboardEvent){
   const i=buttons.indexOf(document.activeElement as HTMLButtonElement)
   const next={ArrowDown:i+1,ArrowUp:i-1,Home:0,End:buttons.length-1}[e.key]
   if(next===undefined&&!['Escape','Tab'].includes(e.key))return
   e.stopImmediatePropagation();e.preventDefault()
   if(next===undefined)close();else focus(next)
  }
  function outside(e){if(!box!.contains(e.target))set(undefined)}
  window.addEventListener('keydown',key,true)
  window.addEventListener('pointerdown',outside,true)
  window.addEventListener('resize',close)
  return ()=>{
   window.removeEventListener('keydown',key,true)
   window.removeEventListener('pointerdown',outside,true)
   window.removeEventListener('resize',close)
  }
 },[menu])
 return menu&&createPortal(<div role="menu" aria-label="快捷操作" ref={ref} className="desktopMenu scroll" onContextMenu={e=>e.preventDefault()}>
  {menu.items.map(([Icon,label,action,style])=><button role="menuitem" key={label} tabIndex={-1} className={style}
   onClick={()=>{close();run(action)}}><Icon/>{label}</button>)}
 </div>,document.body)
}
export async function copyText(text:string){
 await copyToClipboard(text)
 notice('已复制')
}
export function ExternalApps({chat,path}:any){
 const {apps,close}=useApp()
 return <Modal title="在外部应用打开" close={close}>
 <PathTag path={path||chat.directory}/>
 {!apps.some(a=>a.available)&&<Empty>未找到可用的本机应用</Empty>}
 <div className="choiceList">{apps.filter(a=>a.available).map(a=><button className="choiceRow" key={a.id} onClick={()=>run(async()=>{
  await api('chats/'+chat.chatId+'/workspace/open-local',{appId:a.id,relativePath:a.kind==='terminal'?undefined:path})
  close()
 })}>{a.kind==='terminal'?<Terminal/>:a.id==='finder'?<Folder/>:<Code2/>}<b className="grow">{a.name}</b><small>{a.kind==='terminal'?'终端':a.id==='finder'?'系统':'编辑器'}</small><ArrowUpRight/></button>)}</div>
 </Modal>
}
