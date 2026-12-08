import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';

import { logOutAction } from '@/app/account/actions';
import { getCurrentUser } from '@/lib/auth';
import { formatPrice } from '@/lib/money';
import { listOrders } from '@/lib/orders';

export const metadata: Metadata = { title: 'Your account' };

const orderDate = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeZone: 'UTC' });

export default async function AccountPage() {
  const user = await getCurrentUser();
  if (user === null) redirect('/login');
  const orders = await listOrders(user.id);

  return (
    <>
      <h1 className="page-title">Welcome back, {user.name}</h1>
      <p className="muted">Logged in as {user.email}.</p>

      <h2 className="section-title">Your orders</h2>
      {orders.length === 0 ? (
        <p>No orders yet.</p>
      ) : (
        <div className="table-scroll">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Order</th>
                <th scope="col">Date</th>
                <th scope="col">Items</th>
                <th scope="col">Total</th>
              </tr>
            </thead>
            <tbody>
              {orders.map((order) => (
                <tr key={order.id}>
                  <td>
                    <Link href={`/orders/${order.id}`} prefetch={false}>
                      Order #{order.id}
                    </Link>
                  </td>
                  <td>{orderDate.format(order.createdAt)}</td>
                  <td>{order.itemCount}</td>
                  <td>{formatPrice(order.totalCents)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <form action={logOutAction}>
        <button type="submit" className="button secondary">
          Log out
        </button>
      </form>
    </>
  );
}
