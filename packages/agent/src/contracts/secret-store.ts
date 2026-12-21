import type { MaybePromise } from './runtime.js';

export interface SecretStorePort {
  getSecret(secretKey: string): MaybePromise<string | null>;
  setSecret(secretKey: string, value: string): MaybePromise<void>;
  deleteSecret(secretKey: string): MaybePromise<void>;
  listSecretKeys(): MaybePromise<readonly string[]>;
}
