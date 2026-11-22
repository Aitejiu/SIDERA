import type { ChatDirectorySuggestion } from './types.js';

/**
 * Return the absolute literal prefix for which root suggestions are eligible.
 * Bare /cd and absolute prefixes, including partial quoted absolute paths, are
 * eligible; relative paths are not, so the Web never guesses a base.
 */
export function directorySuggestionPrefix(value: string): string | null {
  if (value.includes('\n') || value.includes('\r') || value.includes('\0')) return null;
  const trimmed = value.trimStart();
  if (!trimmed.startsWith('/cd')) return null;
  const after = trimmed.slice(3);
  if (after !== '' && after[0] !== ' ' && after[0] !== '\t') return null;
  if (after === '') return '';
  const argument = after.slice(1).trimStart();
  if (argument === '') return '';
  const first = argument[0];
  if (first === '"' || first === "'") {
    const closing = argument.lastIndexOf(first);
    if (closing > 0) {
      // Whitespace outside the closing quote is argument-edge whitespace.
      if (argument.slice(closing + 1).trim() !== '') return null;
      const inner = argument.slice(1, closing);
      return inner.startsWith('/') ? inner : null;
    }
    const inner = argument.slice(1);
    return inner === '' || inner.startsWith('/') ? inner : null;
  }
  // Unquoted arguments follow the Chat parser's trim semantics at both edges.
  const unquoted = argument.trimEnd();
  if (!unquoted.startsWith('/')) return null;
  if (/\s/.test(unquoted) || unquoted.includes('"') || unquoted.includes("'")) {
    return null;
  }
  return unquoted;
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
