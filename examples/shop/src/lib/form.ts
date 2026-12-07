/** What a form's server action returns when it doesn't redirect. */
export interface FormState {
  error: string | null;
}

export const NO_ERROR: FormState = { error: null };
