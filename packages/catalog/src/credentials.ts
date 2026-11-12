import {
  CatalogModuleError,
  type CredentialReadContext,
  type CredentialRef,
  type SecretAuthorizer,
  type SecretStore
} from './contracts.js';

export const KEYCHAIN_SERVICE = 'agent-workbench.credentials';
export const KEYCHAIN_NAMESPACE = 'workbench.v1';
const LINUX_SECRET_SERVICE_OPTIONS = { linux: { store: 'secret-service' } } as const;

function assertPlatform(
  platform: NodeJS.Platform,
  label: string
): void {
  if (process.platform !== platform) {
    throw new CatalogModuleError(
      'credential_store_unavailable',
      `${label} is only available on ${platform === 'darwin' ? 'macOS' : 'Linux'}.`,
      'credential_store_platform_mismatch'
    );
  }
}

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

function mapLinuxKeyringError(
  error: unknown,
  operation: 'read' | 'write' | 'delete'
): CatalogModuleError {
  const message = keyringMessage(error);
  if (
    message.includes('locked') ||
    message.includes('interaction is not allowed') ||
    message.includes('denied')
  ) {
    return new CatalogModuleError(
      'credential_store_locked',
      'The Linux Secret Service is locked or denied access. Unlock it or approve access, then retry.',
      'secret_service_locked'
    );
  }
  if (message.includes('not found') || message.includes('could not be found')) {
    return new CatalogModuleError(
      'credential_unresolved',
      'The credential is missing from the Linux Secret Service. Set it again or create a new reference.',
      'credential_missing'
    );
  }
  if (
    message.includes('secret service') ||
    message.includes('dbus') ||
    message.includes('no such interface') ||
    message.includes('service unknown') ||
    message.includes('not available') ||
    message.includes('unavailable') ||
    message.includes('failed to connect') ||
    message.includes('could not connect')
  ) {
    return new CatalogModuleError(
      'credential_store_unavailable',
      'The Linux Secret Service is unavailable on this host. Install or start the Secret Service, then retry.',
      'secret_service_unavailable'
    );
  }
  if (operation === 'write') {
    return new CatalogModuleError(
      'credential_write_unknown',
      'The Linux Secret Service write result is unknown. Check the credential before retrying.',
      'secret_service_write_unknown'
    );
  }
  return new CatalogModuleError(
    'credential_store_unavailable',
    'The Linux Secret Service is unavailable. Check the host service and permissions, then retry.',
    'secret_service_unavailable'
  );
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
    assertPlatform('darwin', 'The macOS Keychain store');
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
    assertPlatform('darwin', 'The macOS Keychain store');
    try {
      const { AsyncEntry } = await loadKeyring();
      await new AsyncEntry(KEYCHAIN_SERVICE, accountFor(ref)).setPassword(secret);
    } catch (error) {
      throw mapKeyringError(error, 'write');
    }
  }

  async read(ref: CredentialRef): Promise<string> {
    assertPlatform('darwin', 'The macOS Keychain store');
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
    assertPlatform('darwin', 'The macOS Keychain store');
    try {
      const { AsyncEntry } = await loadKeyring();
      await new AsyncEntry(KEYCHAIN_SERVICE, accountFor(ref)).deletePassword();
    } catch (error) {
      throw mapKeyringError(error, 'delete');
    }
  }
}

/**
 * Linux Secret Service store backed by @napi-rs/keyring. Every operation pins
 * the Secret Service backend explicitly; it never falls back to keyutils or an
 * in-memory kernel keyring. The native module is loaded only on first use.
 */
export class LinuxSecretServiceSecretStore implements SecretStore {
  async putNew(ref: CredentialRef, secret: string): Promise<void> {
    assertPlatform('linux', 'The Linux Secret Service store');
    try {
      const { AsyncEntry } = await loadKeyring();
      const entry = new AsyncEntry(KEYCHAIN_SERVICE, accountFor(ref), LINUX_SECRET_SERVICE_OPTIONS);
      const existing = await entry.getPassword();
      if (existing !== null) {
        throw new CatalogModuleError(
          'credential_already_exists',
          'A Secret Service item already exists for this credential reference.',
          'credential_already_exists'
        );
      }
      await entry.setPassword(secret);
    } catch (error) {
      if (error instanceof CatalogModuleError) throw error;
      throw mapLinuxKeyringError(error, 'write');
    }
  }

  async replaceOwned(ref: CredentialRef, secret: string): Promise<void> {
    assertPlatform('linux', 'The Linux Secret Service store');
    try {
      const { AsyncEntry } = await loadKeyring();
      await new AsyncEntry(
        KEYCHAIN_SERVICE,
        accountFor(ref),
        LINUX_SECRET_SERVICE_OPTIONS
      ).setPassword(secret);
    } catch (error) {
      throw mapLinuxKeyringError(error, 'write');
    }
  }

  async read(ref: CredentialRef): Promise<string> {
    assertPlatform('linux', 'The Linux Secret Service store');
    try {
      const { AsyncEntry } = await loadKeyring();
      const value = await new AsyncEntry(
        KEYCHAIN_SERVICE,
        accountFor(ref),
        LINUX_SECRET_SERVICE_OPTIONS
      ).getPassword();
      if (value === null) {
        throw new CatalogModuleError(
          'credential_unresolved',
          'The credential is missing from the Linux Secret Service. Set it again or create a new reference.',
          'credential_missing'
        );
      }
      return value;
    } catch (error) {
      if (error instanceof CatalogModuleError) throw error;
      throw mapLinuxKeyringError(error, 'read');
    }
  }

  async deleteOwned(ref: CredentialRef): Promise<void> {
    assertPlatform('linux', 'The Linux Secret Service store');
    try {
      const { AsyncEntry } = await loadKeyring();
      await new AsyncEntry(
        KEYCHAIN_SERVICE,
        accountFor(ref),
        LINUX_SECRET_SERVICE_OPTIONS
      ).deletePassword();
    } catch (error) {
      throw mapLinuxKeyringError(error, 'delete');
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
