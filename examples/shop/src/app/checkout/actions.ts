'use server';

import { redirect } from 'next/navigation';

import { getCurrentUser } from '@/lib/auth';
import { getCartId } from '@/lib/cart';
import { formText, type FormState } from '@/lib/form';
import { placeOrder } from '@/lib/orders';

const EMAIL = /^[^\s@]+@[^\s@]+$/;

export async function placeOrderAction(_previous: FormState, form: FormData): Promise<FormState> {
  const name = formText(form, 'name')?.trim() ?? '';
  const email = formText(form, 'email')?.trim() ?? '';
  const address = formText(form, 'address')?.trim() ?? '';
  if (name === '' || address === '' || !EMAIL.test(email)) {
    return { error: 'Please fill in your name, a valid email and your address.' };
  }

  const cartId = await getCartId();
  const user = await getCurrentUser();
  const orderId =
    cartId === undefined
      ? null
      : await placeOrder({ cartId, userId: user?.id ?? null, name, email, address });
  if (orderId === null) return { error: 'Your cart is empty.' };

  redirect(`/orders/${orderId}?placed=1`);
}
