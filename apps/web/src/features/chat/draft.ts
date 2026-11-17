export function draftAfterAck(current: string, submittedSnapshot: string): string {
  return current === submittedSnapshot ? '' : current;
}

export function isDirectoryCommand(text: string): boolean {
  const trimmed = text.trim();
  return trimmed === '/cd' || trimmed.startsWith('/cd ');
}
