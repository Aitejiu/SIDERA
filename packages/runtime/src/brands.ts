import { runtimeBrandIcon, runtimeBrands } from '@botiverse/oar/brands';

import type { RuntimeBrandInfo } from './contracts.js';

/**
 * Static, offline brand icons for the registered runtime kinds. No installation
 * discovery, process launch or network request occurs.
 */
export function listRuntimeBrandIcons(): Readonly<Record<string, RuntimeBrandInfo>> {
  const result: Record<string, RuntimeBrandInfo> = {};
  for (const [kind, brand] of Object.entries(runtimeBrands)) {
    const info = brand as {
      readonly name?: string;
      readonly icon: string;
    };
    const light = runtimeBrandIcon(brand, 'light') ?? info.icon;
    const dark = runtimeBrandIcon(brand, 'dark') ?? info.icon;
    result[kind] = {
      kind,
      name: info.name ?? kind,
      icon: info.icon,
      light,
      dark
    };
  }
  return result;
}
