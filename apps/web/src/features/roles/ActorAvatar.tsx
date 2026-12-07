import { useEffect, useId, useRef, useState } from 'react';

export const AVATAR_EMOJIS: readonly string[] = [
  '🤖',
  '🧠',
  '⚡',
  '🛠️',
  '🔍',
  '🎨',
  '📊',
  '🛡️',
  '🚀',
  '🧪',
  '📝',
  '🌐',
  '🧩',
  '🎯',
  '🔧',
  '💡'
];

export const AVATAR_TONES = [
  { id: 'slate', label: '雾蓝' },
  { id: 'blue', label: '晴空' },
  { id: 'emerald', label: '松石' },
  { id: 'amber', label: '暖沙' },
  { id: 'violet', label: '暮紫' },
  { id: 'rose', label: '藕粉' }
] as const;

export type AvatarTone = (typeof AVATAR_TONES)[number]['id'];

export interface ResolvedAvatar {
  readonly emoji: string | null;
  readonly initial: string;
  readonly tone: AvatarTone;
}

const TONE_IDS = new Set<string>(AVATAR_TONES.map((tone) => tone.id));

function isTone(value: string | undefined): value is AvatarTone {
  return value !== undefined && TONE_IDS.has(value);
}

function hashName(name: string): number {
  let hash = 0;
  const source = name.trim() === '' ? '智能体' : name.trim();
  for (const char of source) {
    hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0;
  }
  return hash;
}

function initialOf(name: string): string {
  const trimmed = name.trim();
  if (trimmed === '') return '?';
  const first = Array.from(trimmed)[0] ?? '?';
  return /[a-z]/i.test(first) ? first.toLocaleUpperCase() : first;
}

/**
 * `role.avatar` is a small safe label persisted by the catalog:
 * a bare emoji, `emoji:<char>:<tone>`, or a short text label.
 */
export function resolveActorAvatar(avatar: string | undefined, name: string): ResolvedAvatar {
  const tone = AVATAR_TONES[hashName(name) % AVATAR_TONES.length]!.id;
  const trimmed = avatar?.trim() ?? '';
  if (trimmed !== '') {
    if (trimmed.startsWith('emoji:')) {
      const [, rawEmoji, rawTone] = trimmed.split(':');
      const emoji = rawEmoji?.trim() ?? '';
      return {
        emoji: emoji === '' ? null : emoji,
        initial: initialOf(name),
        tone: isTone(rawTone) ? rawTone : tone
      };
    } else if (Array.from(trimmed).length <= 4) {
      return { emoji: trimmed, initial: initialOf(name), tone };
    }
  }
  return { emoji: null, initial: initialOf(name), tone };
}

export function avatarValue(emoji: string | null, tone: AvatarTone): string | null {
  if (emoji === null) return null;
  return `emoji:${emoji}:${tone}`;
}

interface ActorAvatarProps {
  readonly name: string;
  readonly avatar?: string;
  readonly size?: number;
  readonly className?: string;
}

export function ActorAvatar({
  name,
  avatar,
  size = 36,
  className = ''
}: ActorAvatarProps) {
  const resolved = resolveActorAvatar(avatar, name);
  const style = { width: size, height: size, fontSize: Math.round(size * 0.44) };
  return (
    <span
      className={`actor-avatar actor-avatar--${resolved.tone}${
        className === '' ? '' : ` ${className}`
      }`}
      style={style}
      aria-hidden="true"
    >
      {resolved.emoji ?? resolved.initial}
    </span>
  );
}

interface AvatarPickerPopoverProps {
  readonly name: string;
  readonly avatar?: string;
  readonly onChange: (avatar: string | null) => void;
  readonly label?: string;
}

export function AvatarPickerPopover({
  name,
  avatar,
  onChange,
  label = '选择头像'
}: AvatarPickerPopoverProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLSpanElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const resolved = resolveActorAvatar(avatar, name);
  const selectedEmoji = resolved.emoji;

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      setOpen(false);
      triggerRef.current?.focus();
    };
    const onPointerDown = (event: MouseEvent) => {
      if (rootRef.current?.contains(event.target as Node)) return;
      setOpen(false);
    };
    window.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('mousedown', onPointerDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('mousedown', onPointerDown);
    };
  }, [open]);

  const pick = (emoji: string) => {
    onChange(avatarValue(emoji, resolved.tone));
  };

  return (
    <span className="avatar-picker" ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className="avatar-picker__trigger"
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => setOpen((current) => !current)}
      >
        <ActorAvatar name={name} avatar={avatar} size={44} />
      </button>
      {open ? (
        <div
          className="avatar-picker__panel"
          id={panelId}
          role="dialog"
          aria-label="选择智能体头像"
        >
          <div className="avatar-picker__section">
            <span className="avatar-picker__caption">表情</span>
            <div className="avatar-picker__grid" role="group" aria-label="表情">
              {AVATAR_EMOJIS.map((emoji) => (
                <button
                  key={emoji}
                  type="button"
                  className={`avatar-picker__emoji${
                    selectedEmoji === emoji ? ' is-selected' : ''
                  }`}
                  aria-label={`使用表情 ${emoji}`}
                  aria-pressed={selectedEmoji === emoji}
                  onClick={() => pick(emoji)}
                >
                  {emoji}
                </button>
              ))}
            </div>
          </div>
          <div className="avatar-picker__section">
            <span className="avatar-picker__caption">底色</span>
            <div className="avatar-picker__tones" role="group" aria-label="头像底色">
              {AVATAR_TONES.map((tone) => (
                <button
                  key={tone.id}
                  type="button"
                  className={`avatar-picker__tone actor-avatar--${tone.id}${
                    resolved.tone === tone.id ? ' is-selected' : ''
                  }`}
                  aria-label={`底色 ${tone.label}`}
                  aria-pressed={resolved.tone === tone.id}
                  onClick={() => {
                    onChange(
                      resolved.emoji === null
                        ? `emoji::${tone.id}`
                        : avatarValue(resolved.emoji, tone.id)
                    );
                  }}
                >
                  <span aria-hidden="true" />
                </button>
              ))}
            </div>
          </div>
          <button
            type="button"
            className="avatar-picker__reset"
            onClick={() => {
              onChange(null);
              setOpen(false);
              triggerRef.current?.focus();
            }}
          >
            恢复默认首字
          </button>
        </div>
      ) : null}
    </span>
  );
}
