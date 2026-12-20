import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  scryptSync
} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  AgentError,
  AgentValidationError,
  type SecretStorePort
} from '../contracts/index.js';

const STORE_FILENAME = 'secrets.enc.json';
const MASTER_KEY_FILENAME = '.master.key';
const AAD = Buffer.from('sidera-agent-secret-store-v1', 'utf8');

interface EncryptedStorePayload {
  readonly version: 1;
  readonly salt: string;
  readonly iv: string;
  readonly tag: string;
  readonly data: string;
}

function atomicWrite0600(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failure when the temp file was never created.
    }
    throw err;
  }
}

export function redactSecrets(text: string, secrets: Iterable<string>): string {
  const unique = [...new Set(secrets)].filter((secret) => secret.length > 0);
  unique.sort((a, b) => b.length - a.length);
  let result = text;
  for (const secret of unique) {
    if (result.includes(secret)) {
      result = result.split(secret).join('[REDACTED]');
    }
  }
  return result;
}

export interface EnvAndFileSecretStore extends SecretStorePort {
  redactSecrets(text: string, secrets?: readonly string[]): string;
}

export interface EnvAndFileSecretStoreOptions {
  readonly dataDir: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly masterKey?: string | Buffer;
}

export function createEnvAndFileSecretStore(
  options: EnvAndFileSecretStoreOptions
): EnvAndFileSecretStore {
  const dataDir = path.resolve(options.dataDir);
  const env = options.env ?? process.env;
  const storePath = path.join(dataDir, STORE_FILENAME);
  const keyPath = path.join(dataDir, MASTER_KEY_FILENAME);
  let cachedMasterKey: Buffer | null = null;

  const getMasterKey = (): Buffer => {
    if (cachedMasterKey) return cachedMasterKey;
    if (options.masterKey !== undefined) {
      cachedMasterKey = Buffer.isBuffer(options.masterKey)
        ? options.masterKey
        : Buffer.from(options.masterKey, 'utf8');
      return cachedMasterKey;
    }
    try {
      const existing = fs.readFileSync(keyPath, 'utf8').trim();
      if (existing.length > 0) {
        cachedMasterKey = Buffer.from(existing, 'base64');
        return cachedMasterKey;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    const generated = randomBytes(32);
    atomicWrite0600(keyPath, `${generated.toString('base64')}\n`);
    cachedMasterKey = generated;
    return cachedMasterKey;
  };

  const readManagedMap = (): Record<string, string> => {
    let raw: string;
    try {
      raw = fs.readFileSync(storePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw err;
    }
    try {
      const payload = JSON.parse(raw) as Partial<EncryptedStorePayload>;
      if (
        payload.version !== 1 ||
        typeof payload.salt !== 'string' ||
        typeof payload.iv !== 'string' ||
        typeof payload.tag !== 'string' ||
        typeof payload.data !== 'string'
      ) {
        throw new Error('Unsupported encrypted secret store payload');
      }
      const salt = Buffer.from(payload.salt, 'base64');
      const iv = Buffer.from(payload.iv, 'base64');
      const tag = Buffer.from(payload.tag, 'base64');
      const ciphertext = Buffer.from(payload.data, 'base64');
      const key = scryptSync(getMasterKey(), salt, 32);
      const decipher = createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAAD(AAD);
      decipher.setAuthTag(tag);
      const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString(
        'utf8'
      );
      const parsed: unknown = JSON.parse(plaintext);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error('Decrypted secret store is not an object');
      }
      const map: Record<string, string> = {};
      for (const [keyName, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof value === 'string') map[keyName] = value;
      }
      return map;
    } catch (err) {
      throw new AgentError('secret_store_error', 'Failed to read encrypted secret store', {
        cause: err
      });
    }
  };

  const writeManagedMap = (map: Record<string, string>): void => {
    const salt = randomBytes(16);
    const iv = randomBytes(12);
    const key = scryptSync(getMasterKey(), salt, 32);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(AAD);
    const encrypted = Buffer.concat([
      cipher.update(JSON.stringify(map), 'utf8'),
      cipher.final()
    ]);
    const tag = cipher.getAuthTag();
    const payload: EncryptedStorePayload = {
      version: 1,
      salt: salt.toString('base64'),
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      data: encrypted.toString('base64')
    };
    atomicWrite0600(storePath, `${JSON.stringify(payload, null, 2)}\n`);
  };

  const assertSecretKey = (secretKey: string): void => {
    if (!secretKey || secretKey.includes('\0')) {
      throw new AgentValidationError('Secret key must be a non-empty string without NUL bytes');
    }
  };

  return {
    getSecret(secretKey: string): string | null {
      assertSecretKey(secretKey);
      const envValue = env[secretKey];
      if (typeof envValue === 'string' && envValue.length > 0) {
        return envValue;
      }
      const map = readManagedMap();
      return Object.hasOwn(map, secretKey) ? map[secretKey]! : null;
    },

    setSecret(secretKey: string, value: string): void {
      assertSecretKey(secretKey);
      if (typeof value !== 'string') {
        throw new AgentValidationError('Secret value must be a string');
      }
      const map = readManagedMap();
      map[secretKey] = value;
      writeManagedMap(map);
    },

    deleteSecret(secretKey: string): void {
      assertSecretKey(secretKey);
      let rawExists = false;
      try {
        fs.statSync(storePath);
        rawExists = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      if (!rawExists) return;
      const map = readManagedMap();
      if (!Object.hasOwn(map, secretKey)) return;
      delete map[secretKey];
      writeManagedMap(map);
    },

    listSecretKeys(): readonly string[] {
      return Object.keys(readManagedMap()).sort();
    },

    redactSecrets(text: string, secrets?: readonly string[]): string {
      if (secrets) return redactSecrets(text, secrets);
      const envSecrets = Object.entries(env)
        .map(([, value]) => value)
        .filter((value): value is string => typeof value === 'string' && value.length > 0);
      const managed = Object.values(readManagedMap());
      return redactSecrets(text, [...envSecrets, ...managed]);
    }
  };
}
