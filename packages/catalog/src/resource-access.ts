import { CatalogModuleError, type ResourceAuthorizeContext, type ResourceAuthorizer } from './contracts.js';

export class DenyAllResourceAuthorizer implements ResourceAuthorizer {
  authorize(): never {
    throw new CatalogModuleError('forbidden', 'Resource access was denied.', 'resource_access_denied');
  }
}

/** Product policy for the loopback-only single-owner host. */
export class LocalOwnerResourceAuthorizer implements ResourceAuthorizer {
  authorize(context: ResourceAuthorizeContext): void {
    if (context.actor !== 'local-owner') {
      throw new CatalogModuleError('forbidden', 'Resource access was denied.', 'resource_access_denied');
    }
  }
}
