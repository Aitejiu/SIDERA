import { beforeEach, describe, expect, it, vi } from 'vitest';

const behavior = vi.hoisted(() => ({
  mode: 'ok' as
    | 'ok'
    | 'open-missing'
    | 'preflight-noreply'
    | 'write-noreply'
    | 'write-missing'
    | 'delete-noreply'
    | 'read-noreply'
    | 'locked'
}));

vi.mock('@napi-rs/keyring', () => {
  class AsyncEntry {
    constructor() {
      if (behavior.mode === 'open-missing') {
        throw new Error('DBus error: ServiceUnknown');
      }
    }

    async getPassword(): Promise<string | null> {
      if (behavior.mode === 'preflight-noreply' || behavior.mode === 'read-noreply') {
        throw new Error('DBus error: NoReply: blocked the reply');
      }
      return null;
    }

    async setPassword(): Promise<void> {
      if (behavior.mode === 'write-noreply') {
        throw new Error('DBus error: NoReply: blocked the reply');
      }
      if (behavior.mode === 'write-missing') {
        throw new Error('DBus error: ServiceUnknown');
      }
      if (behavior.mode === 'locked') {
        throw new Error('Secret Service is locked');
      }
    }

    async deletePassword(): Promise<boolean> {
      if (behavior.mode === 'delete-noreply') {
        throw new Error('DBus error: NoReply: blocked the reply');
      }
      return true;
    }
  }
  return { AsyncEntry };
});

import { LinuxSecretServiceSecretStore } from '../src/credentials.js';

const REF = { credentialId: '00000000-0000-4000-8000-000000000001' };

describe.skipIf(process.platform !== 'linux')('Linux Secret Service error mapping', () => {
  beforeEach(() => {
    behavior.mode = 'ok';
  });

  it('keeps a missing service at open time unavailable', async () => {
    behavior.mode = 'open-missing';
    const store = new LinuxSecretServiceSecretStore();
    await expect(store.putNew(REF, 'fake')).rejects.toMatchObject({
      code: 'credential_store_unavailable',
      reasonCode: 'secret_service_unavailable'
    });
  });

  it('classifies a no-reply preflight read as unavailable, not a write unknown', async () => {
    behavior.mode = 'preflight-noreply';
    const store = new LinuxSecretServiceSecretStore();
    await expect(store.putNew(REF, 'fake')).rejects.toMatchObject({
      code: 'credential_store_unavailable',
      reasonCode: 'secret_service_unavailable'
    });
  });

  it('keeps a no-reply after putNew started as write-unknown', async () => {
    behavior.mode = 'write-noreply';
    const store = new LinuxSecretServiceSecretStore();
    await expect(store.putNew(REF, 'fake')).rejects.toMatchObject({
      code: 'credential_write_unknown',
      reasonCode: 'secret_service_write_unknown'
    });
  });

  it('does not treat "blocked the reply" as locked', async () => {
    behavior.mode = 'write-noreply';
    const store = new LinuxSecretServiceSecretStore();
    try {
      await store.putNew(REF, 'fake');
      throw new Error('expected failure');
    } catch (error) {
      expect(error).toMatchObject({
        code: 'credential_write_unknown',
        reasonCode: 'secret_service_write_unknown'
      });
      expect(error).not.toMatchObject({ code: 'credential_store_locked' });
    }
  });

  it('classifies a missing service during write as unavailable', async () => {
    behavior.mode = 'write-missing';
    const store = new LinuxSecretServiceSecretStore();
    await expect(store.putNew(REF, 'fake')).rejects.toMatchObject({
      code: 'credential_store_unavailable',
      reasonCode: 'secret_service_unavailable'
    });
  });

  it('keeps replace and delete no-reply results unknown', async () => {
    behavior.mode = 'write-noreply';
    await expect(
      new LinuxSecretServiceSecretStore().replaceOwned(REF, 'fake')
    ).rejects.toMatchObject({
      code: 'credential_write_unknown',
      reasonCode: 'secret_service_write_unknown'
    });

    behavior.mode = 'delete-noreply';
    await expect(new LinuxSecretServiceSecretStore().deleteOwned(REF)).rejects.toMatchObject({
      code: 'credential_write_unknown',
      reasonCode: 'secret_service_write_unknown'
    });
  });

  it('classifies a no-reply read as unavailable', async () => {
    behavior.mode = 'read-noreply';
    await expect(new LinuxSecretServiceSecretStore().read(REF)).rejects.toMatchObject({
      code: 'credential_store_unavailable',
      reasonCode: 'secret_service_unavailable'
    });
  });

  it('keeps a genuinely locked service distinct', async () => {
    behavior.mode = 'locked';
    await expect(new LinuxSecretServiceSecretStore().replaceOwned(REF, 'fake')).rejects.toMatchObject({
      code: 'credential_store_locked',
      reasonCode: 'secret_service_locked'
    });
  });
});
