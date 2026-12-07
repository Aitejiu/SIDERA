import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode
} from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, Search } from 'lucide-react';

import { isTopOverlay, pushOverlay, removeOverlay } from './overlayStack.js';

export interface StudioSelectOption<T extends string = string> {
  readonly value: T;
  readonly label: string;
  readonly description?: string;
  readonly icon?: ReactNode;
  readonly badge?: string;
  readonly group?: string;
  readonly disabled?: boolean;
  readonly keywords?: string;
}

export type StudioSelectSize = 'sm' | 'md' | 'lg';

export interface StudioSelectProps<T extends string = string> {
  readonly id?: string;
  readonly options: readonly StudioSelectOption<T>[];
  readonly value: T | '';
  readonly onChange: (value: T) => void;
  readonly placeholder?: string;
  readonly ariaLabel?: string;
  readonly ariaLabelledBy?: string;
  readonly disabled?: boolean;
  readonly size?: StudioSelectSize;
  readonly searchable?: boolean;
  readonly className?: string;
  readonly emptyMessage?: string;
  readonly searchPlaceholder?: string;
}

interface PopupCoords {
  readonly top?: number;
  readonly bottom?: number;
  readonly left: number;
  readonly width: number;
  readonly maxHeight: number;
}

const VIEWPORT_MARGIN = 8;
const POPUP_MIN_WIDTH = 220;
const POPUP_ESTIMATED_HEIGHT = 300;

function normalizedKeywords(option: StudioSelectOption): string {
  return `${option.label} ${option.description ?? ''} ${option.badge ?? ''} ${option.keywords ?? ''}`
    .toLocaleLowerCase()
    .trim();
}

export function StudioSelect<T extends string = string>({
  id,
  options,
  value,
  onChange,
  placeholder = '请选择',
  ariaLabel,
  ariaLabelledBy,
  disabled = false,
  size = 'md',
  searchable,
  className,
  emptyMessage = '没有可选项',
  searchPlaceholder = '搜索…'
}: StudioSelectProps<T>) {
  const generatedId = useId();
  const triggerId = id ?? `${generatedId}-trigger`;
  const listboxId = `${generatedId}-listbox`;
  const rootRef = useRef<HTMLSpanElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const token = useRef(Symbol('studio-select')).current;
  const composingRef = useRef(false);
  const lastQueryRef = useRef('');
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(-1);
  const [coords, setCoords] = useState<PopupCoords>({
    top: 0,
    left: 0,
    width: POPUP_MIN_WIDTH,
    maxHeight: POPUP_ESTIMATED_HEIGHT
  });

  const selectedOption = options.find((option) => option.value === value);
  const searchEnabled = searchable ?? options.length > 10;

  const filteredOptions = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase();
    if (normalized === '') return options;
    return options.filter((option) => normalizedKeywords(option).includes(normalized));
  }, [options, query]);

  const enabledIndexes = useMemo(
    () =>
      filteredOptions
        .map((option, index) => (option.disabled === true ? -1 : index))
        .filter((index) => index >= 0),
    [filteredOptions]
  );

  const close = (restoreFocus: boolean) => {
    setOpen(false);
    setQuery('');
    lastQueryRef.current = '';
    removeOverlay(token);
    if (restoreFocus && triggerRef.current?.isConnected) {
      triggerRef.current.focus();
    }
  };
  const closeRef = useRef(close);
  closeRef.current = close;

  const openPopup = () => {
    if (disabled) return;
    const selectedIndex = options.findIndex((option) => option.value === value);
    const firstEnabled = options.findIndex((option) => option.disabled !== true);
    lastQueryRef.current = '';
    setQuery('');
    setActiveIndex(selectedIndex >= 0 && !options[selectedIndex]?.disabled ? selectedIndex : firstEnabled);
    setOpen(true);
    pushOverlay(token);
  };

  useEffect(() => {
    return () => removeOverlay(token);
  }, [token]);

  useEffect(() => {
    if (!open) return;
    if (searchEnabled) {
      searchRef.current?.focus();
    }
  }, [open, searchEnabled]);

  useEffect(() => {
    if (!open) return;
    const onDocumentKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (!isTopOverlay(token)) return;
      if (event.isComposing || composingRef.current) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      closeRef.current(true);
    };
    document.addEventListener('keydown', onDocumentKeyDown, true);
    return () => document.removeEventListener('keydown', onDocumentKeyDown, true);
  }, [open, token]);

  useEffect(() => {
    if (disabled && open) closeRef.current(false);
  }, [disabled, open]);

  useEffect(() => {
    if (lastQueryRef.current === query) return;
    lastQueryRef.current = query;
    if (!open) return;
    const firstEnabled = filteredOptions.findIndex((option) => option.disabled !== true);
    setActiveIndex(firstEnabled);
    // filteredOptions intentionally stays out of the dependency list: parents often
    // pass inline option arrays, and active highlight must survive unrelated renders.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, query]);

  useLayoutEffect(() => {
    if (!open) return;
    const updatePosition = () => {
      const trigger = triggerRef.current;
      if (!trigger) return;
      const rect = trigger.getBoundingClientRect();
      const width = Math.min(
        Math.max(rect.width, POPUP_MIN_WIDTH),
        Math.max(POPUP_MIN_WIDTH, window.innerWidth - VIEWPORT_MARGIN * 2)
      );
      const below = window.innerHeight - rect.bottom - VIEWPORT_MARGIN * 2;
      const above = rect.top - VIEWPORT_MARGIN * 2;
      const placeAbove = below < POPUP_ESTIMATED_HEIGHT && above > below;
      const maxHeight = Math.max(120, Math.min(POPUP_ESTIMATED_HEIGHT, placeAbove ? above : below));
      const left = Math.min(
        Math.max(VIEWPORT_MARGIN, rect.left),
        Math.max(VIEWPORT_MARGIN, window.innerWidth - width - VIEWPORT_MARGIN)
      );
      if (placeAbove) {
        setCoords({
          bottom: Math.max(VIEWPORT_MARGIN, window.innerHeight - rect.top + 4),
          left,
          width,
          maxHeight
        });
      } else {
        setCoords({ top: rect.bottom + 4, left, width, maxHeight });
      }
    };
    updatePosition();
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target === null) return;
      if (rootRef.current?.contains(target) || popupRef.current?.contains(target)) return;
      close(false);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [open]);

  useEffect(() => {
    if (!open || activeIndex < 0) return;
    const option = document.getElementById(`${listboxId}-option-${activeIndex}`);
    option?.scrollIntoView?.({ block: 'nearest' });
  }, [activeIndex, listboxId, open]);

  const moveActive = (direction: 1 | -1) => {
    if (enabledIndexes.length === 0) return;
    const current = enabledIndexes.indexOf(activeIndex);
    const next =
      current >= 0
        ? enabledIndexes[(current + direction + enabledIndexes.length) % enabledIndexes.length]
        : enabledIndexes[direction === 1 ? 0 : enabledIndexes.length - 1];
    if (next !== undefined) setActiveIndex(next);
  };

  const choose = (option: StudioSelectOption<T> | undefined) => {
    if (option === undefined || option.disabled === true) return;
    onChange(option.value);
    close(true);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLSpanElement>) => {
    if (event.nativeEvent.isComposing || composingRef.current) return;
    if (!open) {
      if (
        event.key === 'Enter' ||
        event.key === ' ' ||
        event.key === 'ArrowDown' ||
        event.key === 'ArrowUp'
      ) {
        event.preventDefault();
        openPopup();
      }
      return;
    }
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        moveActive(1);
        return;
      case 'ArrowUp':
        event.preventDefault();
        moveActive(-1);
        return;
      case 'Home':
        event.preventDefault();
        if (enabledIndexes.length > 0) setActiveIndex(enabledIndexes[0]!);
        return;
      case 'End':
        event.preventDefault();
        if (enabledIndexes.length > 0) setActiveIndex(enabledIndexes[enabledIndexes.length - 1]!);
        return;
      case 'Enter':
        event.preventDefault();
        choose(filteredOptions[activeIndex]);
        return;
      case ' ':
        if (event.target instanceof HTMLInputElement) return;
        event.preventDefault();
        choose(filteredOptions[activeIndex]);
        return;
      case 'Tab':
        close(true);
        return;
      default:
        return;
    }
  };

  const renderOption = (option: StudioSelectOption<T>, index: number) => {
    const active = index === activeIndex;
    const selected = option.value === value;
    return (
      <li
        key={option.value}
        id={`${listboxId}-option-${index}`}
        role="option"
        aria-selected={selected}
        aria-disabled={option.disabled === true || undefined}
        className={`studio-select__option${active ? ' is-active' : ''}`}
        onMouseEnter={() => {
          if (option.disabled !== true) setActiveIndex(index);
        }}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => choose(option)}
      >
        {option.icon ? <span className="studio-select__icon" aria-hidden="true">{option.icon}</span> : null}
        <span className="studio-select__option-main">
          <span className="studio-select__option-label">{option.label}</span>
          {option.description ? (
            <span className="studio-select__option-description">{option.description}</span>
          ) : null}
        </span>
        {option.badge ? <span className="studio-select__option-badge">{option.badge}</span> : null}
        {selected ? <Check className="studio-select__check" size={14} aria-hidden="true" /> : null}
      </li>
    );
  };

  const renderedOptions: ReactNode[] = [];
  let lastGroup: string | undefined;
  filteredOptions.forEach((option, index) => {
    if (option.group !== undefined && option.group !== lastGroup) {
      renderedOptions.push(
        <li
          key={`group:${option.group}:${index}`}
          role="presentation"
          className="studio-select__group-label"
        >
          {option.group}
        </li>
      );
      lastGroup = option.group;
    }
    renderedOptions.push(renderOption(option, index));
  });

  return (
    <span
      ref={rootRef}
      className={`studio-select studio-select--${size}${className ? ` ${className}` : ''}`}
      onKeyDown={onKeyDown}
    >
      <button
        ref={triggerRef}
        type="button"
        id={triggerId}
        role="combobox"
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-controls={open && filteredOptions.length > 0 ? listboxId : undefined}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        aria-activedescendant={
          open && activeIndex >= 0 && activeIndex < filteredOptions.length
            ? `${listboxId}-option-${activeIndex}`
            : undefined
        }
        aria-autocomplete={searchEnabled ? 'list' : undefined}
        disabled={disabled}
        className="studio-select__trigger"
        onClick={() => {
          if (open) close(true);
          else openPopup();
        }}
      >
        <span
          className={`studio-select__value${selectedOption === undefined ? ' studio-select__value--placeholder' : ''}`}
        >
          {selectedOption?.icon ? (
            <span className="studio-select__icon" aria-hidden="true">{selectedOption.icon}</span>
          ) : null}
          <span className="studio-select__value-label">
            {selectedOption?.label ?? placeholder}
          </span>
        </span>
        <ChevronDown className="studio-select__chevron" size={14} aria-hidden="true" />
      </button>

      {open
        ? createPortal(
            <div
              ref={popupRef}
              className="studio-select__popup"
              style={{
                ...(coords.top === undefined ? {} : { top: coords.top }),
                ...(coords.bottom === undefined ? {} : { bottom: coords.bottom }),
                left: coords.left,
                width: coords.width,
                maxHeight: coords.maxHeight
              }}
              data-studio-select-popup="true"
            >
              {searchEnabled ? (
                <label className="studio-select__search">
                  <Search size={12} aria-hidden="true" />
                  <input
                    ref={searchRef}
                    type="search"
                    value={query}
                    aria-label="搜索选项"
                    placeholder={searchPlaceholder}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(event) => setQuery(event.target.value)}
                    onCompositionStart={() => {
                      composingRef.current = true;
                    }}
                    onCompositionEnd={() => {
                      composingRef.current = false;
                    }}
                  />
                </label>
              ) : null}
              {filteredOptions.length === 0 ? (
                <p className="studio-select__empty">{emptyMessage}</p>
              ) : (
                <ul
                  id={listboxId}
                  role="listbox"
                  aria-label={ariaLabel ?? '选项列表'}
                  className="studio-select__list"
                >
                  {renderedOptions}
                </ul>
              )}
            </div>,
            document.body
          )
        : null}
    </span>
  );
}
