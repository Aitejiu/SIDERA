// @vitest-environment jsdom
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {parse} from 'postcss'
import {flushSync} from 'react-dom'
import {createRoot} from 'react-dom/client'
import {afterEach,expect,it,vi} from 'vitest'
import {ctx,pixelAvatars} from './core'
import {Editor} from './Studio'
import {Runtime} from './Systems'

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

// jsdom has no layout engine. Check the actual conditional rules separately from the DOM.
const css=parse(['style','studio','dialogs'].map(name=>
 readFileSync(join(import.meta.dirname,name+'.css'),'utf8')).join('\n'))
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
