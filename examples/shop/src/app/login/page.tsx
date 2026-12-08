import type { Metadata } from 'next';
import { redirect } from 'next/navigation';

import { LoginForm } from '@/components/LoginForm';
import { getCurrentUser } from '@/lib/auth';

export const metadata: Metadata = { title: 'Log in' };

export default async function LoginPage() {
  if ((await getCurrentUser()) !== null) redirect('/account');

  return (
    <div className="narrow">
      <h1 className="page-title">Log in</h1>
      <LoginForm />
      <p className="muted">
        Demo account: <code>demo@example.com</code>, password <code>pairrun-demo-password</code>.
      </p>
    </div>
  );
}
