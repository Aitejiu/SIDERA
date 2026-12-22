import {expect,it} from 'vitest'
import {actions} from '../panels/chats/trajectory'

const event=(kind:string,data:object)=>({kind:'tool.'+kind,sequence:1,createdAt:'2026-01-01T00:00:00Z',data:{toolCallId:'call',...data}})

it('assembles streamed arguments and output without losing the file target',()=>{
 const records=[
  event('start',{name:'read'}),
  event('delta',{inputDelta:'{"path":"src/'}),
  event('delta',{inputDelta:'index.ts","startLine":15}',outputDelta:'a'}),
  event('delta',{outputDelta:'b'})
 ]
 expect(actions(records)[0]).toMatchObject({pending:true,path:'src/index.ts',line:15,output:'ab'})
 expect(actions([...records,event('result',{ok:true})])[0]).toMatchObject({pending:false,output:'ab'})
})

it('uses a complete argument snapshot and separates command failure details',()=>{
 const [row]=actions([
  event('start',{name:'shell',input:''}),
  event('update',{input:JSON.stringify({command:'npm test\necho done'})}),
  event('result',{ok:false,content:[{text:'{"stderr":"missing script","exitCode":1}'}]})
 ])
 expect(row).toMatchObject({title:'npm test',input:'npm test\necho done',output:'missing script',failed:true,exitCode:1})
})

it.each(['todos','steps','plan'])('formats %s as checklist items, not raw JSON',key=>{
 const [row]=actions([event('start',{name:'update_plan',input:{[key]:[
  {content:'完成',status:'completed'},{step:'进行',status:'in_progress'}
 ]}})])
 expect(row.title).toBe('(1/2)')
 expect(row.todos?.map(t=>t.text)).toEqual(['完成','进行'])
 expect(row.input).toBe('')
})
