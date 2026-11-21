import type { RuntimeAuthorizer } from './contracts.js';
import { RuntimeModuleError } from './errors.js';

/**
 * Adapter-owned translation of an authorizer denial into the public login
 * contract. A host policy only needs to refuse `native.login`; it does not
 * need to know adapter reason codes.
 */
export function authorizeNativeLogin(
  authorizer: RuntimeAuthorizer,
  context: Parameters<RuntimeAuthorizer['authorize']>[1]
): void {
  try {
    authorizer.authorize('native.login', context);
  } catch (error) {
    if (error instanceof RuntimeModuleError && error.reasonCode === 'native_login_forbidden') throw error;
    throw new RuntimeModuleError(
      'runtime_unavailable',
      'Native login launch is not authorized by the host policy.',
      'native_login_forbidden'
    );
  }
}
