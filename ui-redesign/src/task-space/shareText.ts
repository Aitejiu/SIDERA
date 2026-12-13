import {useSyncExternalStore} from 'react'

const uuid=/[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}/gi
const marker=/sidera_conversation_share|\[SIDERA Shared Conversation:|sidera task (?:search|read)-shared/i
const clean=(s:string)=>s.replace(uuid,'')
 .replace(/^.*(?:sidera task (?:search|read)-shared|On-demand history search authorized|Share ID:|sidera_conversation_share|SIDERA Shared Conversation:).*$/gim,'')
 .replace(/^### Selected Turns\s*/m,'').replace(/^\*\*Turn #(\d+)\*\*/gm,'第 $1 轮')
 .replace(/^> User: /gm,'问：').replace(/^Assistant: /gm,'答：').trim()

export function parseShare(raw=''){
 const text=raw.trim()
 const xml=text.match(/^<sidera_conversation_share\b([^>]*)>([\s\S]*?)<\/sidera_conversation_share\s*>/i)
 const old=!xml&&text.match(/^\[SIDERA Shared Conversation: (.*)\]\r?\n- Source: (.*) \([^)]+\)\r?\n- Share ID: (\S+) \((\w+), (\d+) turns snapshot\)/)
 if(!xml&&!old)return null
 const attrs=xml?new DOMParser().parseFromString('<share '+xml[1]+'/>','application/xml').documentElement:null
 const get=(key:string)=>attrs?.getAttribute(key)||''
 const body=xml?xml[2]:text.slice(old![0].length)
 const selected=(get('mode')||old?.[4])==='selected_turns'
 const count=get('turns')||body.match(/^\*\*Turn #/gm)?.length||old?.[5]
 const searchable=xml?get('searchable')==='true':body.includes('search-shared')
 const label=selected?'精选 '+count+' 轮':'智能总结'+(searchable?' · 支持检索':'')
 const title=clean(get('source_title')||old?.[2]||'')||'分享的对话'
 const note=xml?text.slice(xml[0].length).trim():''
 const preview=clean(body).replace(/^### .*轮对话摘要）\s*/,'').replace(/^\s*-?\s*(?:\*\*)?第 \d+ 轮(?:\*\*)?\s*$/gm,'').replace(/^\s*-\s+(?=[问答]：)/gm,'').trim()
 return {id:get('id')||old?.[3],agent:get('sender')==='agent',label,title,preview,
  envelope:xml?.[0]||text,note,searchable,plain:['对话分享 · '+title+' · '+label,preview,note].filter(Boolean).join('\n\n')}
}
export function visibleText(text=''){
 if(!marker.test(text))return text
 return parseShare(text)?.plain||clean(text)||'对话分享'
}
export const visibleTitle=(title:string)=>marker.test(title)?parseShare(title)?.title||'对话分享':title

// A draft belongs to the receiving chat and must survive navigation, not a browser restart.
const listeners=new Set<()=>void>()
const subscribe=(fn:()=>void)=>{listeners.add(fn);return ()=>{listeners.delete(fn)}}
const drafts=new Map<string,NonNullable<ReturnType<typeof parseShare>>>()
export function stage(chatId:string,raw?:string){
 const card=parseShare(raw)
 if(card)drafts.set(chatId,card)
 else drafts.delete(chatId)
 listeners.forEach(fn=>fn())
}
export function useShareDraft(chatId:string){
 return useSyncExternalStore(subscribe,()=>drafts.get(chatId))
}
export function compose(envelope:string|undefined,note:string){
 return [envelope,note].filter(Boolean).join('\n\n')
}
