'use client';

import { useActionState } from 'react';

import { logInAction } from '@/app/login/actions';
import { NO_ERROR } from '@/lib/form';

export function LoginForm() {
  const [state, formAction, pending] = useActionState(logInAction, NO_ERROR);

  return (
    <form action={formAction} className="form">
      <label>
        Email
        <input name="email" type="email" autoComplete="email" required />
      </label>
      <label>
        Password
        <input name="password" type="password" autoComplete="current-password" required />
      </label>
      {state.error !== null && (
        <p role="alert" className="error">
          {state.error}
        </p>
      )}
      <button type="submit" className="button" disabled={pending}>
        Log in
      </button>
    </form>
  );
}
