// Text edits by intent. Applied to the newest server text, so concurrent edits
// elsewhere in the note survive (the server itself is last-write-wins).
import { UserError } from './errors.ts';

export type TextChange =
  | { mode: 'replace'; value: string }
  | { mode: 'append'; value: string }
  | { mode: 'prepend'; value: string }
  | { mode: 'edit'; find: string; replace: string; all?: boolean | undefined };

export function applyTextChange(current: string, change: TextChange): string {
  switch (change.mode) {
    case 'replace':
      return change.value;
    case 'append':
      if (!current) return change.value;
      return current.endsWith('\n') || change.value.startsWith('\n') ? current + change.value : `${current}\n${change.value}`;
    case 'prepend':
      if (!current) return change.value;
      return change.value.endsWith('\n') || current.startsWith('\n') ? change.value + current : `${change.value}\n${current}`;
    case 'edit': {
      if (!change.find) throw new UserError('invalid', '`find` must not be empty.');
      const count = current.split(change.find).length - 1;
      if (count === 0)
        throw new UserError('not_found', 'The text to find is not in the note. It may have changed: read the note again and copy the exact text.', {
          currentText: current,
        });
      if (count > 1 && !change.all)
        throw new UserError('ambiguous', `The text to find appears ${count} times. Include more surrounding text, or set all: true to replace every occurrence.`, {
          occurrences: count,
        });
      return change.all ? current.split(change.find).join(change.replace) : current.replace(change.find, () => change.replace);
    }
  }
}
