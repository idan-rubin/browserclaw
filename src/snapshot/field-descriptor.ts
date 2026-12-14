export const SENSITIVE_AUTOCOMPLETE_TOKENS = new Set([
  'cc-csc',
  'cc-number',
  'current-password',
  'new-password',
  'one-time-code',
]);

export const PASSWORD_FIELD_SELECTOR = 'input[type="password" i]';

/** Keeps previously sensitive fields masked after their attributes change. */
export const PASSWORD_FIELD_MARKER_ATTRIBUTE = 'data-bc-password';

export const SENSITIVE_FIELD_SELECTOR = [
  PASSWORD_FIELD_SELECTOR,
  `[${PASSWORD_FIELD_MARKER_ATTRIBUTE}]`,
  ...[...SENSITIVE_AUTOCOMPLETE_TOKENS].map((token) => `[autocomplete~="${token}" i]`),
].join(', ');

export const UNMARKED_SENSITIVE_FIELD_SELECTOR = `:is(${SENSITIVE_FIELD_SELECTOR}):not([${PASSWORD_FIELD_MARKER_ATTRIBUTE}])`;

export interface FieldDescriptor {
  tagName: string;
  type?: string | null;
  autocomplete?: string | null;
  marked?: boolean;
}

export function isSensitiveFieldDescriptor(field: FieldDescriptor): boolean {
  if (field.marked === true || (field.tagName.toLowerCase() === 'input' && field.type?.toLowerCase() === 'password'))
    return true;
  return (field.autocomplete ?? '')
    .toLowerCase()
    .split(/\s+/)
    .some((token) => SENSITIVE_AUTOCOMPLETE_TOKENS.has(token));
}
