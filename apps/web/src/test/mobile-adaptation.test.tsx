// @vitest-environment jsdom
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {parse} from 'postcss'
import {flushSync} from 'react-dom'
import {createRoot} from 'react-dom/client'
import {afterEach,expect,it,vi} from 'vitest'
import {ctx,Modal,ModalFoot,pixelAvatars} from '../shared/core'
import { Editor } from '../panels/roles/RoleEditor';
import { Runtime } from '../panels/runtimes/RuntimesPanel';
import {TerminalDrawer,TerminalProvider,TerminalTrigger} from '../panels/chats/workspace-terminal/WorkspaceTerminal'

const host=document.createElement('div')
const root=createRoot(host)
const app={rt:[],roles:[],chats:[],configs:[],prefs:{},keys:[],res:[]}
const button=(selector:string)=>document.querySelector<HTMLButtonElement>(selector)!
const click=(el:HTMLElement)=>flushSync(()=>el.click())
afterEach(()=>{
 flushSync(()=>root.render(null))
 host.remove()
 vi.unstubAllGlobals()
})

it('keeps both update actions, stacked days and all four breakdowns available',async()=>{
 const values={sessions:1234567,requests:5678901,totalTokens:9876543210,costUsd:123456789.12}
 const byModel=['a','b'].map(modelKey=>({...values,modelKey,modelId:modelKey,providerId:'cloud'}))
 const totals={...values,totalTokens:2*values.totalTokens,costUsd:2*values.costUsd,cacheSavingsUsd:1234}
 const usage={totals,availableProviders:[],byModel,byProvider:[{...totals,providerId:'cloud'}],
  byRuntimeKind:[{...totals,kind:'cli'}],byRole:[{...totals,roleId:'r',name:'角色'}],
  series:Array.from({length:7},(_,i)=>({...totals,byModel,date:'2026-12-1'+i}))}
 vi.stubGlobal('EventSource',EventTarget)
 vi.stubGlobal('fetch',async(path:string)=>({ok:true,json:async()=>({
  data:path.includes('usage?')?usage:{jobs:[],items:[]}
 })}))
 document.body.append(host)
 flushSync(()=>root.render(<ctx.Provider value={app}><Runtime/></ctx.Provider>))
 await vi.waitFor(()=>expect(host.querySelectorAll('.usageMetrics strong')).toHaveLength(4))
 expect(host.querySelector('.usageMetrics strong')?.textContent).toBe('$246,913,578.24')
 expect(host.querySelector('.runtimeTitle .runtimeActions')?.textContent).toMatch(/检查更新.*全部更新/)
 const bars=host.querySelectorAll<HTMLButtonElement>('.usageGraph .dayBar')
 expect(bars).toHaveLength(7)
 for(const i of [0,6]){
  expect(bars[i].querySelectorAll('i')).toHaveLength(2)
  click(bars[i])
  expect(host.querySelector('[role=tooltip]')?.textContent).toContain(usage.series[i].date)
 }
 flushSync(()=>bars[6].dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true})))
 expect(host.querySelector('.dayInfo')).toBeNull()
 const tabs=host.querySelectorAll<HTMLButtonElement>('.breakdown .tabs button')
 for(const [i,name] of ['a','cloud','cli','角色'].entries()){
  click(tabs[i])
  expect(host.querySelector('.breakRow + .breakRow .cut')?.textContent).toContain(name)
 }
})

it('keeps all avatar names, sticky form actions and keyboard dismissal in the role editor',()=>{
 document.body.append(host)
 flushSync(()=>root.render(<ctx.Provider value={app}><Editor/></ctx.Provider>))
 expect(document.querySelector('.modal>.form>.modalFoot')).not.toBeNull()
 const avatar=button('[aria-label="选择头像"]')
 click(avatar)
 const choices=document.querySelectorAll<HTMLButtonElement>('.popup .pixelGrid button')
 expect(choices).toHaveLength(12)
 expect([...choices].map(el=>el.textContent)).toEqual(pixelAvatars.map(([,name])=>name))
 click(choices[11])
 expect(document.activeElement).toBe(avatar)
 const pick=button('.modal .twocol [aria-label="思考强度"]')
 click(pick)
 expect(document.activeElement).toBe(button('.popup [role=option]'))
 flushSync(()=>document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'})))
 expect(document.querySelector('.popup')).toBeNull()
 expect(document.activeElement).toBe(pick)
})

it('resizes the terminal from its visible height across viewport changes and reopening',async()=>{
 // Model the live computed style returned by browsers, including fractional dvh.
 const style={minHeight:'180px',maxHeight:'380px'}
 vi.stubGlobal('getComputedStyle',()=>style)
 const resize=(min:number,max:number)=>{
  style.minHeight=min+'px'
  style.maxHeight=max+'px'
  flushSync(()=>window.dispatchEvent(new Event('resize')))
 }
 vi.stubGlobal('fetch',()=>new Promise(()=>{}))
 document.body.append(host)
 const current={chatId:'terminal-resize',directory:'/project'}
 flushSync(()=>root.render(<ctx.Provider value={{...app,current,apps:[]}}>
  <TerminalProvider reveal={()=>{}} hidden={false}><TerminalTrigger/><TerminalDrawer branch=""/></TerminalProvider>
 </ctx.Provider>))
 const trigger=button('.ptyTrigger')
 click(trigger)
 const grip=button('.ptyGrip')
 const panel=grip.parentElement!
 const check=(min:number,max:number,now:number)=>{
  expect(['min','max','now'].map(k=>grip.getAttribute('aria-value'+k))).toEqual([min,max,now].map(String))
  expect(panel.style.height).toBe(now+'px')
 }
 const key=(key:string)=>flushSync(()=>grip.dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true})))
 grip.hasPointerCapture=()=>true
 panel.getBoundingClientRect=()=>new DOMRect(0,0,390,844)
 grip.dispatchEvent(new MouseEvent('pointermove',{clientY:344,bubbles:true}))
 await vi.waitFor(()=>expect(grip.getAttribute('aria-valuenow')).toBe('380'))
 check(180,380,380)
 key('ArrowDown')
 check(180,380,360)
 resize(161,161)
 check(161,161,161)
 resize(180,540)
 check(180,540,360)
 key('ArrowUp')
 check(180,540,380)
 resize(180,560)
 check(180,560,380)
 click(trigger)
 resize(180,322.46)
 click(trigger)
 check(180,322.46,322.46)
 key('ArrowDown')
 check(180,322.46,302.46)
 localStorage.removeItem('astra:workspace-terminal-height')
})

// jsdom has no layout engine. Check the actual conditional rules separately from the DOM.
const cssPaths:Record<string,string>={'style':'shared/style','studio':'shared/studio','task-space/space':'panels/task-space/space','dialogs':'shared/dialogs','workspace-terminal/panel':'panels/chats/workspace-terminal/panel'}
const css=parse(['style','studio','task-space/space','dialogs','workspace-terminal/panel'].map(name=>
 readFileSync(join(import.meta.dirname,'..',(cssPaths[name]??name)+'.css'),'utf8')).join('\n'))
function declaration(selector:string,property:string,condition=''){
 let value:string|undefined
 css.walkRules(rule=>{
  if(!rule.selectors.includes(selector))return
  const parent=rule.parent
  const scope=parent?.type==='atrule'?parent.name+parent.params:''
  if(scope.replace(/\s/g,'')===condition)rule.walkDecls(property,d=>{value=d.value.replace(/\s/g,'')})
 })
 return value
}
it('keeps phone share and drawer dialogs fullscreen with only one safe area',()=>{
 // Apply the phone rules in import order with nonzero insets, without needing layout.
 let phone=''
 css.walkAtRules('media',rule=>{
  if(rule.nodes&&rule.params.replace(/\s/g,'')==='(max-width:600px)')
   phone+=rule.nodes.join('\n').replaceAll('env(safe-area-inset-top)','44px').replaceAll('env(safe-area-inset-bottom)','34px')
 })
 document.body.append(host)
 for(const title of ['分享对话','对话分享','任务详情','新建智能体']){
  const drawer=title==='对话分享'||title==='任务详情'
  const hasFooter=title!=='对话分享'
  flushSync(()=>root.render(<><style>{phone}</style><Modal title={title} drawer={drawer} wide={!drawer}>
   {hasFooter&&<ModalFoot/>}
  </Modal></>))
  const modal=document.querySelector('.modal')!
  const box=getComputedStyle(modal)
  if(title==='新建智能体'){
   expect(box.maxWidth).toBe(innerWidth-16+'px')
   expect(box.maxHeight).toBe(innerHeight-88+'px')
   expect(getComputedStyle(modal.querySelector('.modalFoot')!).paddingBottom).toBe('46px')
   continue
  }
  expect([box.width,box.height,box.maxWidth,box.maxHeight]).toEqual(['100%',innerHeight+'px','none','none'])
  expect(box.paddingBlock).toBe('44px 34px')
  expect(getComputedStyle(modal.querySelector('header')!).paddingTop).toBe(drawer?'17px':'8px')
  if(hasFooter)expect(getComputedStyle(modal.querySelector('.modalFoot')!).paddingBottom).toBe('12px')
 }
})
it('applies matching terminal height limits at the phone breakpoint',()=>{
 expect(declaration('.ptyPanel','min-height')).toBe('180px')
 expect(declaration('.ptyPanel','max-height')).toBe('min(560px,60dvh)')
 expect(declaration('.ptyPanel','min-height','media(max-width:600px)')).toBe('min(180px,46dvh)')
 expect(declaration('.ptyPanel','max-height','media(max-width:600px)')).toBe('min(46dvh,380px)')
})
it('switches four KPI tracks to two in narrow containers and one below 350px',()=>{
 expect(declaration('.usageMetrics','grid-template-columns')).toBe('repeat(4,minmax(0,1fr))')
 expect(declaration('.usageMetrics','grid-template-columns','container(max-width:920px)')).toBe('repeat(2,minmax(0,1fr))')
 expect(declaration('.usageMetrics','grid-template-columns','media(width<350px)')).toBe('1fr')
 expect(declaration('.usageMetrics strong','overflow-wrap')).toBe('anywhere')
 expect(declaration('.breakRow span','overflow-wrap','container(max-width:600px)')).toBe('anywhere')
 expect(declaration('.dayInfo','width','media(max-width:600px)')).toContain('100vw-16px')
})
it('collapses both editors, caps popups and reserves the bottom inset',()=>{
 for(const scope of ['.studio','.modal']){
  expect(declaration(scope+' .twocol','grid-template-columns','media(max-width:560px)')).toBe('1fr')
 }
 expect(declaration('.pixelGrid','grid-template-columns','media(max-width:420px)')).toBe('repeat(3,1fr)')
 expect(declaration('.popup','max-width')).toBe('calc(100vw-16px)')
 expect(declaration('.modal>.form','overflow')).toBe('auto')
 expect(declaration('.modalFoot','padding-bottom','media(max-width:600px)')).toContain('env(safe-area-inset-bottom)')
})
