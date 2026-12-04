import { clearDraft, draftKey, readDraft, writeDraft } from '../../app/objectDrafts.js';

export const CREATE_AGENT_TASK_KEY = draftKey('role', 'new', 'task');
const FORM_KEY = draftKey('role', 'new', 'form');
const SAVE_KEY = draftKey('role', 'new', 'save');

export interface CreateAgentFormDraft {
  readonly choiceKey: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly effort: string;
  readonly authMode: 'native_current' | 'workbench_credential';
  readonly credentialId: string;
  readonly name: string;
  readonly description: string;
  readonly instructions: string;
  readonly skillIds?: readonly string[];
}

export interface CreateAgentSaveDraft {
  readonly createdConfigId: string | null;
  readonly createdConfigIntent: string | null;
  readonly writeUncertain: 'config' | 'role' | null;
  readonly roleId: string | null;
  readonly roleName: string | null;
  readonly error: string | null;
  readonly notice: string | null;
}

export function readCreateAgentForm(): CreateAgentFormDraft | undefined {
  return readDraft<CreateAgentFormDraft>(FORM_KEY);
}

export function writeCreateAgentForm(value: CreateAgentFormDraft): void {
  writeDraft(FORM_KEY, value);
}

export function readCreateAgentSave(): CreateAgentSaveDraft | undefined {
  return readDraft<CreateAgentSaveDraft>(SAVE_KEY);
}

export function writeCreateAgentSave(value: CreateAgentSaveDraft): CreateAgentSaveDraft {
  writeDraft(SAVE_KEY, value);
  return value;
}

export function patchCreateAgentSave(
  patch: Partial<CreateAgentSaveDraft>
): CreateAgentSaveDraft {
  const previous = readCreateAgentSave();
  return writeCreateAgentSave({
    createdConfigId: previous?.createdConfigId ?? null,
    createdConfigIntent: previous?.createdConfigIntent ?? null,
    writeUncertain: previous?.writeUncertain ?? null,
    roleId: previous?.roleId ?? null,
    roleName: previous?.roleName ?? null,
    error: previous?.error ?? null,
    notice: previous?.notice ?? null,
    ...patch
  });
}

export function clearCreateAgentSession(): void {
  clearDraft(FORM_KEY);
  clearDraft(SAVE_KEY);
  clearDraft(CREATE_AGENT_TASK_KEY);
}
