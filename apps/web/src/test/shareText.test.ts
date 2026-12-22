// @vitest-environment jsdom
import {expect,it} from 'vitest'
import {compose,parseShare,visibleText,visibleTitle} from '../shared/shareText'

const id='00000000-1234-5678-abcd-000000000000'
const envelope='<sidera_conversation_share id="'+id+'" source_title="A &amp; B" sender="agent" mode="summary_and_index" searchable="true">\n摘要\n- sidera task search-shared '+id+'\n</sidera_conversation_share>'

it('keeps the intact wire payload separate from the human note',()=>{
 const card=parseShare(compose(envelope,'请检查'))!
 expect(card).toMatchObject({agent:true,searchable:true,title:'A & B',note:'请检查',preview:'摘要'})
 expect(compose(card.envelope,'')).toBe(envelope)
 expect(card.plain).not.toMatch(/sidera|00000000/i)
 expect(card.plain).toContain('请检查')
})

it('recognizes legacy selected turns without exposing identifiers',()=>{
 const raw='[SIDERA Shared Conversation: demo]\n- Source: title ('+id+')\n- Share ID: '+id+' (selected_turns, 12 turns snapshot)\n### Selected Turns\n**Turn #3**\n> User: abc\nAssistant: def'
 expect(parseShare(raw)).toMatchObject({id,title:'title',label:'精选 1 轮'})
 expect(visibleText(raw)).not.toMatch(/SIDERA|00000000|Share ID/)
 expect(visibleText(raw)).toContain('答：def')
})

it('keeps truncated auto-titles safe and ordinary messages unchanged',()=>{
 expect(visibleTitle(envelope.slice(0,60))).toBe('对话分享')
 expect(visibleText('  hello\nworld')).toBe('  hello\nworld')
})
