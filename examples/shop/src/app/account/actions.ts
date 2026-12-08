'use server';

import { redirect } from 'next/navigation';

import { logOut } from '@/lib/auth';

export async function logOutAction(): Promise<void> {
  await logOut();
  redirect('/');
}
