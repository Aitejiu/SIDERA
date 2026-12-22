import { stringify } from 'yaml';
import { api, Modal, ModalFoot, useApp } from '../../shared/core';
import { Save, trim, useForm } from '../../shared/studio-primitives';

export function NewSkill() {
  const {
      field,
      x
    } = useForm({}),
    {
      close,
      refresh,
      go
    } = useApp();
  return <Modal title="新建技能" close={close}>{field('name', '技能名称', {
      placeholder: 'example-skill'
    })}{field('description', '技能说明')}{field('content', '技能指令正文', {
      multi: true,
      rows: 8
    })}<ModalFoot close={close}><Save disabled={!x.name || !x.content || !x.description} on={async () => {
      const a = await api('skills', {
        name: x.name,
        description: x.description,
        package: {
          format: 'sidera-skill-v1',
          files: [{
            path: 'SKILL.md',
            encoding: 'utf8',
            content: '---\n' + stringify(trim(x, 'name description')) + '---\n' + x.content
          }]
        }
      });
      await refresh();
      const slug = a?.slug || String(a?.resourceId || '').replace(/^skill:/, '');
      go('skills/' + slug);
    }}>创建技能</Save></ModalFoot></Modal>;
}
