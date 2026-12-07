'use client';

import { useActionState } from 'react';

import { placeOrderAction } from '@/app/checkout/actions';
import { NO_ERROR } from '@/lib/form';

export function CheckoutForm({ name, email }: { name: string; email: string }) {
  const [state, formAction, pending] = useActionState(placeOrderAction, NO_ERROR);

  return (
    <form action={formAction} className="form">
      <label>
        Name
        <input name="name" autoComplete="name" required defaultValue={name} />
      </label>
      <label>
        Email
        <input name="email" type="email" autoComplete="email" required defaultValue={email} />
      </label>
      <label>
        Address
        <textarea name="address" autoComplete="street-address" required rows={3} />
      </label>
      {state.error !== null && (
        <p role="alert" className="error">
          {state.error}
        </p>
      )}
      <button type="submit" className="button" disabled={pending}>
        Place order
      </button>
    </form>
  );
}
