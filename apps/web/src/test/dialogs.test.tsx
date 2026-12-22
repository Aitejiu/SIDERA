// @vitest-environment jsdom
import {it,expect} from 'vitest'
import {createRoot} from 'react-dom/client'
import {flushSync} from 'react-dom'
import {askConfirm,ConfirmHost,Modal} from '../shared/core'

it('preserves the underlying sheet, draft and trigger on cancellation', async()=>{
 const node=document.createElement('div')
 document.body.append(node)
 const root=createRoot(node)
 let closed=false
 flushSync(()=>root.render(<><Modal drawer title="详情" close={()=>closed=true}>
   <input defaultValue="未保存"/><button id="trigger">归档任务</button>
 </Modal><ConfirmHost/></>))
 const trigger=document.querySelector<HTMLButtonElement>('#trigger')!
 trigger.focus()
 let result:Promise<boolean>
 const ask=()=>flushSync(()=>{result=askConfirm({title:'归档？',action:'归档',description:'测试'})})
 ask()
 expect(document.activeElement?.textContent).toBe('归档')
 flushSync(()=>document.activeElement!.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true})))
 expect(await result!).toBe(false)
 expect(closed).toBe(false)
 expect(document.activeElement).toBe(trigger)
 expect(document.querySelector('input')?.value).toBe('未保存')
 ask()
 flushSync(()=>document.querySelector('.confirmLayer')!.dispatchEvent(new MouseEvent('mousedown',{bubbles:true})))
 expect(await result!).toBe(false)
 ask()
 flushSync(()=>document.querySelector<HTMLButtonElement>('.confirmBox .primary')!.click())
 expect(await result!).toBe(true)
 root.unmount()
 node.remove()
})
