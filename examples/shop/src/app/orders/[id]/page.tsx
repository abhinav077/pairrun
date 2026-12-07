import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';

import { CartReset } from '@/components/CartReset';
import { getCurrentUser } from '@/lib/auth';
import { getCartId } from '@/lib/cart';
import { parseId } from '@/lib/ids';
import { formatPrice } from '@/lib/money';
import { getOrder } from '@/lib/orders';

interface Props {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ placed?: string }>;
}

export const metadata: Metadata = { title: 'Order' };

const orderDate = new Intl.DateTimeFormat('en-US', { dateStyle: 'long', timeZone: 'UTC' });

export default async function OrderPage({ params, searchParams }: Props) {
  const id = parseId((await params).id);
  if (id === null) notFound();
  const [order, cartId, user] = await Promise.all([getOrder(id), getCartId(), getCurrentUser()]);

  // A guest's order: only the browser that placed it may see it. An account's
  // order: only that account, so logging out on a shared computer hides it.
  const placedHere = order?.userId === null && order.cartId !== null && order.cartId === cartId;
  const ownedByUser = user !== null && order?.userId === user.id;
  if (order === undefined || !(placedHere || ownedByUser)) notFound();

  const justPlaced = (await searchParams).placed === '1';

  return (
    <>
      {justPlaced && <CartReset />}
      <h1 className="page-title">
        {justPlaced ? `Thank you, ${order.name}!` : `Order #${order.id}`}
      </h1>
      <p>
        Order #{order.id}, placed {orderDate.format(order.createdAt)}. It goes to {order.address}.
      </p>
      <div className="table-scroll">
        <table className="table">
          <thead>
            <tr>
              <th scope="col">Product</th>
              <th scope="col">Quantity</th>
              <th scope="col">Total</th>
            </tr>
          </thead>
          <tbody>
            {order.lines.map((line) => (
              <tr key={line.productId}>
                <td>
                  <Link href={`/products/${line.slug}`} prefetch={false}>
                    {line.name}
                  </Link>
                </td>
                <td>{line.quantity}</td>
                <td>{formatPrice(line.quantity * line.priceCents)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="subtotal">
        Total <strong>{formatPrice(order.totalCents)}</strong>
      </p>
      <Link href="/" prefetch={false}>
        Back to the shop
      </Link>
    </>
  );
}
