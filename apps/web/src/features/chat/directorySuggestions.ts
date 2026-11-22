import type { ChatDirectorySuggestion } from './types.js';

/**
 * Return the absolute literal prefix for which root suggestions are eligible.
 * Bare /cd is eligible; relative/partial quoted paths are not, so the Web never
 * guesses a base or lists a directory it does not have an absolute argument for.
 */
export function directorySuggestionPrefix(value: string): string | null {
  if (value.includes('\n') || value.includes('\r') || value.includes('\0')) return null;
  const trimmed = value.trimStart();
  if (!trimmed.startsWith('/cd')) return null;
  const after = trimmed.slice(3);
  if (after !== '' && after[0] !== ' ' && after[0] !== '\t') return null;
  const prefix = after.trim();
  if (prefix === '') return '';
  if (!prefix.startsWith('/')) return null;
  if (/\s/.test(prefix) || prefix.includes('"') || prefix.includes("'")) return null;
  return prefix;
}

export function filterDirectorySuggestions(
  suggestions: readonly ChatDirectorySuggestion[],
  prefix: string | null
): readonly ChatDirectorySuggestion[] {
  if (prefix === null) return [];
  if (prefix === '') return suggestions;
  return suggestions.filter((suggestion) => suggestion.path.startsWith(prefix));
}

/**
 * Format one root as the complete single-line /cd argument. Returns null when
 * the existing literal grammar cannot carry the path without inventing escapes.
 */
export function formatDirectoryCommand(pathValue: string): string | null {
  if (
    pathValue.includes('\n') ||
    pathValue.includes('\r') ||
    pathValue.includes('\0')
  ) {
    return null;
  }
  const hasDouble = pathValue.includes('"');
  const hasSingle = pathValue.includes("'");
  if (hasDouble && hasSingle) return null;
  if (!hasDouble && !hasSingle && !/\s/.test(pathValue)) return `/cd ${pathValue}`;
  const delimiter = hasDouble ? "'" : '"';
  return `/cd ${delimiter}${pathValue}${delimiter}`;
}
