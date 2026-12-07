'use server';

import { redirect } from 'next/navigation';

import { logIn } from '@/lib/auth';
import type { FormState } from '@/lib/form';

export async function logInAction(_previous: FormState, form: FormData): Promise<FormState> {
  const email = String(form.get('email') ?? '');
  const password = String(form.get('password') ?? '');
  if (!(await logIn(email, password))) return { error: 'Wrong email or password.' };
  redirect('/account');
}
