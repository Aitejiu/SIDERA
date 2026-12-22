// @vitest-environment jsdom
import {afterEach,expect,it,vi} from 'vitest'
import {createRoot} from 'react-dom/client'
import {flushSync} from 'react-dom'
import {Avatar,ctx,pixelAvatars} from '../shared/core'
import {Receipts} from '../panels/runtimes/Updates'

const key='astra:dismissed-update-jobs'
const node=document.createElement('div')
const root=createRoot(node)
const app={rt:[{kind:'dsh',brand:{name:'DeepSeek Harness'}}]}
const job={kind:'dsh',runtimeId:'dsh',previousVersion:'v0.2.2-rc.5',currentVersion:'v0.3.0-rc.1',
  migratedRuntimeConfigIds:[],queuedAt:'2026-12-15',strategyLabel:'npm'}
const jobs=['running','queued','succeeded','failed'].map(status=>({...job,jobId:status,status})) as any[]
const render=()=>flushSync(()=>root.render(<ctx.Provider value={app}><Receipts jobs={jobs}/></ctx.Provider>))
const leave=()=>flushSync(()=>root.render(null))
afterEach(()=>{leave();vi.useRealTimers();localStorage.clear()})

it('renders only known pixel keys, retaining emoji and initial fallbacks',()=>{
 flushSync(()=>root.render(<>
  {pixelAvatars.map(([key])=><Avatar key={key} role={{avatar:'pixel:'+key}}/>)}
  <Avatar role={{name:'Test',avatar:'pixel:../other'}}/>
  <Avatar role={{avatar:'emoji:*:blue'}}/>
 </>))
 expect(node.querySelectorAll('.pixelAvatar img')).toHaveLength(12)
 expect(node.querySelector('img')?.getAttribute('src')).toBe('/avatars/manager.png')
 expect(node.textContent).toBe('T*')
})

it('separates versions and persists manual dismissal of finished jobs only',()=>{
 render()
 expect(node.querySelector('.succeeded summary')?.textContent).toContain('DeepSeek Harness v0.2.2-rc.5')
 expect(node.querySelectorAll('[aria-label="关闭更新提示"]')).toHaveLength(2)
 const close=node.querySelector<HTMLButtonElement>('.failed + button')!
 flushSync(()=>close.click())
 expect(node.querySelector('.failed')).toBeNull()
 expect(JSON.parse(localStorage.getItem(key)!)).toEqual(['failed'])
})

it('marks displayed successes read on leave, retaining active and failed jobs',()=>{
 render()
 leave()
 render()
 expect(node.querySelector('.succeeded')).toBeNull()
 expect(node.querySelectorAll('details')).toHaveLength(3)
 expect(node.querySelector('.failed')).not.toBeNull()
})

it('keeps an open log visible and dismisses after twelve collapsed seconds',()=>{
 vi.useFakeTimers()
 render()
 const log=node.querySelector<HTMLDetailsElement>('.succeeded')!
 function toggle(open:boolean){
  flushSync(()=>{log.open=open;log.dispatchEvent(new Event('toggle'))})
 }
 toggle(true)
 flushSync(()=>vi.advanceTimersByTime(15000))
 expect(node.contains(log)).toBe(true)
 toggle(false)
 flushSync(()=>vi.advanceTimersByTime(11999))
 expect(node.contains(log)).toBe(true)
 flushSync(()=>vi.advanceTimersByTime(1))
 expect(node.contains(log)).toBe(false)
 expect(JSON.parse(localStorage.getItem(key)!)).toEqual(['succeeded'])
})
