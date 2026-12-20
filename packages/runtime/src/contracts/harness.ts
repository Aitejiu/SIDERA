declare module './types.js' {
  interface ConfigSanitizationRule {
    /**
     * Optional key inside a seeded config whose object map holds native
     * environment variables. Explicit session/module env overrides delete
     * matching keys from this map before the isolated config is serialized.
     */
    readonly embeddedEnvKey?: string;
  }

  interface MountCanvas {
    /**
     * Records baseline host environment forwarding without marking the key as
     * an explicit session/module override.
     */
    seedHostEnv(key: string, value: string | null): void;
  }
}

export {};
