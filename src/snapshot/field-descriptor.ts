export const SENSITIVE_AUTOCOMPLETE_TOKENS = new Set([
  'cc-csc',
  'cc-number',
  'current-password',
  'new-password',
  'one-time-code',
]);

export const SENSITIVE_FIELD_SELECTOR = [
  'input[type="password" i]',
  ...[...SENSITIVE_AUTOCOMPLETE_TOKENS].map((token) => `[autocomplete~="${token}" i]`),
].join(', ');

export interface FieldDescriptor {
  tagName: string;
  type?: string | null;
  autocomplete?: string | null;
}

export function isSensitiveFieldDescriptor(field: FieldDescriptor): boolean {
  if (field.tagName.toLowerCase() === 'input' && field.type?.toLowerCase() === 'password') return true;
  return (field.autocomplete ?? '')
    .toLowerCase()
    .split(/\s+/)
    .some((token) => SENSITIVE_AUTOCOMPLETE_TOKENS.has(token));
}
