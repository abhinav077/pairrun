/** What a form's server action returns when it doesn't redirect. */
export interface FormState {
  error: string | null;
}

export const NO_ERROR: FormState = { error: null };

/**
 * A text field from a submitted form, or null if it's missing or holds a NUL
 * byte. Postgres can't store a NUL, so letting one through would turn a bad
 * form into a 500; with null the action answers with its usual message.
 */
export function formText(form: FormData, name: string): string | null {
  const value = form.get(name);
  return typeof value === 'string' && !value.includes('\0') ? value : null;
}
