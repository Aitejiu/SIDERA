import { useSyncExternalStore } from 'react';

import type { RuntimeBrandInfo } from '../chat/types.js';
import {
  brandIconDataUri,
  getRuntimeBrandStoreSnapshot,
  runtimeShortBadge,
  subscribeRuntimeBrandStore
} from './runtimeCatalog.js';

interface RuntimeBrandIconProps {
  readonly kind: string;
  readonly brand?: RuntimeBrandInfo;
  readonly size?: number;
  readonly className?: string;
}

export function RuntimeBrandIcon({
  kind,
  brand,
  size = 20,
  className = ''
}: RuntimeBrandIconProps) {
  useSyncExternalStore(
    subscribeRuntimeBrandStore,
    getRuntimeBrandStoreSnapshot,
    getRuntimeBrandStoreSnapshot
  );
  const theme = getRuntimeBrandStoreSnapshot().theme;
  const uri = brandIconDataUri(brand, theme, kind);
  if (uri !== null) {
    return (
      <span
        className={`runtime-brand-icon${className ? ` ${className}` : ''}`}
        style={{ width: size + 8, height: size + 8 }}
        aria-hidden="true"
      >
        <img
          src={uri}
          alt=""
          width={size}
          height={size}
          decoding="async"
          className="runtime-brand-icon__img"
        />
      </span>
    );
  }
  return (
    <span
      className={`runtime-brand-icon runtime-brand-icon--fallback${className ? ` ${className}` : ''}`}
      style={{ width: size + 8, height: size + 8 }}
      aria-hidden="true"
    >
      {runtimeShortBadge(kind, brand)}
    </span>
  );
}
