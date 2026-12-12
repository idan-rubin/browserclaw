export const SENSITIVE_AUTOCOMPLETE_TOKENS = new Set([
  'cc-csc',
  'cc-number',
  'current-password',
  'new-password',
  'one-time-code',
]);

export const PASSWORD_FIELD_SELECTOR = 'input[type="password" i]';

/** Stays on an input that was a password field, so a "show password" toggle does not unmask it. */
export const PASSWORD_FIELD_MARKER_ATTRIBUTE = 'data-bc-password';

export const UNMARKED_PASSWORD_FIELD_SELECTOR = `${PASSWORD_FIELD_SELECTOR}:not([${PASSWORD_FIELD_MARKER_ATTRIBUTE}])`;

export const SENSITIVE_FIELD_SELECTOR = [
  PASSWORD_FIELD_SELECTOR,
  `input[${PASSWORD_FIELD_MARKER_ATTRIBUTE}]`,
  ...[...SENSITIVE_AUTOCOMPLETE_TOKENS].map((token) => `[autocomplete~="${token}" i]`),
].join(', ');

export interface FieldDescriptor {
  tagName: string;
  type?: string | null;
  autocomplete?: string | null;
  marked?: boolean;
}

export function isSensitiveFieldDescriptor(field: FieldDescriptor): boolean {
  if (field.tagName.toLowerCase() === 'input' && (field.type?.toLowerCase() === 'password' || field.marked === true))
    return true;
  return (field.autocomplete ?? '')
    .toLowerCase()
    .split(/\s+/)
    .some((token) => SENSITIVE_AUTOCOMPLETE_TOKENS.has(token));
}
