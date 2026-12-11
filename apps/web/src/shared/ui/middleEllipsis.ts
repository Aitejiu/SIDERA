/**
 * Truncates long identifiers (branch names, directory leaf names) in the middle
 * so both the leading prefix (e.g. `feat/`) and distinguishing trailing segment
 * (e.g. `-resume`) remain visible in narrow slots.
 */
export function middleEllipsis(
  value: string,
  maxChars: number,
  headChars?: number,
  tailChars?: number
): string {
  if (maxChars <= 0) return '';
  const chars = Array.from(value);
  if (chars.length <= maxChars) return value;
  if (maxChars === 1) return chars[0]!;
  if (maxChars === 2) return `${chars[0]}…`;

  const budget = maxChars - 1;
  if (headChars !== undefined || tailChars !== undefined) {
    let head = Math.max(1, headChars ?? Math.ceil(budget / 2));
    let tail = Math.max(1, tailChars ?? Math.floor(budget / 2));
    if (head + tail > budget) {
      if (tailChars === undefined) {
        head = Math.min(head, budget - 1);
        tail = budget - head;
      } else if (headChars === undefined) {
        tail = Math.min(tail, budget - 1);
        head = budget - tail;
      } else {
        const ratio = head / (head + tail);
        head = Math.max(1, Math.min(budget - 1, Math.round(budget * ratio)));
        tail = budget - head;
      }
    }
    return `${chars.slice(0, head).join('')}…${chars.slice(chars.length - tail).join('')}`;
  }

  // Keep `<prefix>/` (e.g. `feat/`) when followed by a longer branch body.
  const slashIndex = chars.indexOf('/');
  if (
    slashIndex > 0 &&
    slashIndex + 1 <= Math.floor(maxChars * 0.45) &&
    chars.length - slashIndex - 1 > 3
  ) {
    const prefixLength = slashIndex + 1;
    const innerBudget = budget - prefixLength;
    if (innerBudget >= 2) {
      const innerHead = Math.max(1, Math.floor(innerBudget * 0.45));
      const innerTail = innerBudget - innerHead;
      return `${chars.slice(0, prefixLength + innerHead).join('')}…${chars
        .slice(chars.length - innerTail)
        .join('')}`;
    }
  }

  const head = Math.ceil(budget / 2);
  const tail = budget - head;
  return `${chars.slice(0, head).join('')}…${chars.slice(chars.length - tail).join('')}`;
}
