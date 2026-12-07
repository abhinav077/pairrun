import Link from 'next/link';

import { CartLink } from '@/components/CartLink';
import { getCurrentUser } from '@/lib/auth';
import { listCategories } from '@/lib/catalog';

export async function Header() {
  const [categories, user] = await Promise.all([listCategories(), getCurrentUser()]);

  return (
    <header className="header">
      <div className="container header-inner">
        <Link href="/" prefetch={false} className="logo">
          pairrun shop
        </Link>
        <nav aria-label="Categories">
          <ul>
            {categories.map((category) => (
              <li key={category.id}>
                <Link href={`/category/${category.slug}`} prefetch={false}>
                  {category.name}
                </Link>
              </li>
            ))}
          </ul>
        </nav>
        <div className="header-actions">
          {user === null ? (
            <Link href="/login" prefetch={false}>
              Log in
            </Link>
          ) : (
            <Link href="/account" prefetch={false}>
              {user.name}
            </Link>
          )}
          <CartLink />
        </div>
      </div>
    </header>
  );
}
