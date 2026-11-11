import {
  CatalogModuleError,
  type CredentialReadContext,
  type CredentialRef,
  type SecretAuthorizer,
  type SecretStore
} from './contracts.js';

export const KEYCHAIN_SERVICE = 'agent-workbench.credentials';
export const KEYCHAIN_NAMESPACE = 'workbench.v1';

type KeyringModule = typeof import('@napi-rs/keyring');
let keyringModulePromise: Promise<KeyringModule> | undefined;

function loadKeyring(): Promise<KeyringModule> {
  keyringModulePromise ??= import('@napi-rs/keyring');
  return keyringModulePromise;
}

function accountFor(ref: CredentialRef): string {
  return `${KEYCHAIN_NAMESPACE}:${ref.credentialId}`;
}

function keyringMessage(error: unknown): string {
  return error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
}

function mapKeyringError(error: unknown, operation: 'read' | 'write' | 'delete'): CatalogModuleError {
  const message = keyringMessage(error);
  if (
    message.includes('locked') ||
    message.includes('interaction is not allowed') ||
    message.includes('denied')
  ) {
    return new CatalogModuleError(
      'credential_store_locked',
      'The macOS Keychain is locked or denied access. Unlock it or approve access, then retry.',
      'keychain_locked'
    );
  }
  if (message.includes('not found') || message.includes('could not be found')) {
    return new CatalogModuleError(
      'credential_unresolved',
      'The credential is missing from the macOS Keychain. Set it again or create a new reference.',
      'credential_missing'
    );
  }
  if (operation === 'write') {
    return new CatalogModuleError(
      'credential_write_unknown',
      'The macOS Keychain write result is unknown. Check the credential before retrying.',
      'keychain_write_unknown'
    );
  }
  return new CatalogModuleError(
    'credential_store_unavailable',
    'The macOS Keychain is unavailable. Unlock it or check system permissions, then retry.',
    'keychain_unavailable'
  );
}

/**
 * macOS Keychain store backed by @napi-rs/keyring. The native module is loaded
 * only on first use; importing the catalog package has no OS-keychain effect.
 * Only entries under this service and namespace are touched.
 */
export class MacOSKeychainSecretStore implements SecretStore {
  async putNew(ref: CredentialRef, secret: string): Promise<void> {
    try {
      const { AsyncEntry } = await loadKeyring();
      const entry = new AsyncEntry(KEYCHAIN_SERVICE, accountFor(ref));
      const existing = await entry.getPassword();
      if (existing !== null) {
        throw new CatalogModuleError(
          'credential_already_exists',
          'A Keychain item already exists for this credential reference.',
          'credential_already_exists'
        );
      }
      await entry.setPassword(secret);
    } catch (error) {
      if (error instanceof CatalogModuleError) throw error;
      throw mapKeyringError(error, 'write');
    }
  }

  async replaceOwned(ref: CredentialRef, secret: string): Promise<void> {
    try {
      const { AsyncEntry } = await loadKeyring();
      await new AsyncEntry(KEYCHAIN_SERVICE, accountFor(ref)).setPassword(secret);
    } catch (error) {
      throw mapKeyringError(error, 'write');
    }
  }

  async read(ref: CredentialRef): Promise<string> {
    try {
      const { AsyncEntry } = await loadKeyring();
      const value = await new AsyncEntry(KEYCHAIN_SERVICE, accountFor(ref)).getPassword();
      if (value === null) {
        throw new CatalogModuleError(
          'credential_unresolved',
          'The credential is missing from the macOS Keychain. Set it again or create a new reference.',
          'credential_missing'
        );
      }
      return value;
    } catch (error) {
      if (error instanceof CatalogModuleError) throw error;
      throw mapKeyringError(error, 'read');
    }
  }

  async deleteOwned(ref: CredentialRef): Promise<void> {
    try {
      const { AsyncEntry } = await loadKeyring();
      await new AsyncEntry(KEYCHAIN_SERVICE, accountFor(ref)).deletePassword();
    } catch (error) {
      throw mapKeyringError(error, 'delete');
    }
  }
}

export class LocalOwnerSecretAuthorizer implements SecretAuthorizer {
  authorize(context: CredentialReadContext, _ref: CredentialRef): void {
    if (context.actor !== 'local-owner') {
      throw new CatalogModuleError(
        'forbidden',
        'Credential reads are limited to the local owner.',
        'local_owner_required'
      );
    }
  }
}

export class DenyAllSecretAuthorizer implements SecretAuthorizer {
  authorize(_context: CredentialReadContext, _ref: CredentialRef): void {
    throw new CatalogModuleError(
      'forbidden',
      'Credential reads are not authorized for this caller.',
      'credential_read_denied'
    );
  }
}

export function createUnavailableSecretStore(): SecretStore {
  const unavailable = (): never => {
    throw new CatalogModuleError(
      'credential_store_unavailable',
      'No credential store is configured in this process.',
      'secret_store_unavailable'
    );
  };
  return {
    async putNew(): Promise<void> {
      unavailable();
    },
    async replaceOwned(): Promise<void> {
      unavailable();
    },
    async read(): Promise<string> {
      return unavailable();
    },
    async deleteOwned(): Promise<void> {
      unavailable();
    }
  };
}
