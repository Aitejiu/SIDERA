export interface SystemPickPathRequest {
  readonly mode?: 'directory' | 'file' | 'all';
  readonly title?: string;
  readonly initialPath?: string;
}

export interface SystemPickPathResult {
  readonly cancelled: boolean;
  readonly path: string | null;
}

export interface SystemPathPickerPort {
  pickPath(request?: SystemPickPathRequest): Promise<SystemPickPathResult>;
}

export type LocalAppKind = 'editor' | 'system' | 'terminal';

export interface LocalAppDescriptor {
  readonly id: string;
  readonly name: string;
  readonly kind: LocalAppKind;
  readonly installed: boolean;
  readonly appPath?: string;
  readonly command?: string;
  readonly bundleId?: string;
}

export interface LocalAppLaunchRequest {
  readonly app: LocalAppDescriptor;
  readonly directory: string;
  readonly file?: string | null;
  readonly line?: number | null;
}

export interface LocalAppLauncherPort {
  launch(request: LocalAppLaunchRequest): Promise<void>;
}

export interface LocalAppsProviderPort {
  list(): readonly LocalAppDescriptor[];
}

export interface OpenLocalAppPort {
  open(input: {
    readonly appId: string;
    readonly directory: string;
    readonly relativePath?: string;
    readonly line?: number;
  }): Promise<void>;
}
