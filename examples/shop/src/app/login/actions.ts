'use server';

import { redirect } from 'next/navigation';

import { logIn } from '@/lib/auth';
import { formText, type FormState } from '@/lib/form';

export async function logInAction(_previous: FormState, form: FormData): Promise<FormState> {
  const email = formText(form, 'email');
  const password = formText(form, 'password');
  if (email === null || password === null || !(await logIn(email, password))) {
    return { error: 'Wrong email or password.' };
  }
  redirect('/account');
}
