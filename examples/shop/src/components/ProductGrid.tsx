import Link from 'next/link';

import { Stars } from '@/components/Stars';
import type { ProductSummary } from '@/lib/catalog';
import { PRODUCT_THUMB, productThumbUrl } from '@/lib/images';
import { formatPrice } from '@/lib/money';

export function ProductGrid({ products }: { products: ProductSummary[] }) {
  return (
    <ul className="grid">
      {products.map((product) => (
        <li key={product.id} className="card">
          <Link href={`/products/${product.slug}`} prefetch={false} className="card-link">
            <img
              src={productThumbUrl(product.slug)}
              width={PRODUCT_THUMB.width}
              height={PRODUCT_THUMB.height}
              alt=""
              loading="lazy"
              decoding="async"
            />
            <h3>{product.name}</h3>
          </Link>
          <p className="card-meta">
            <span className="price">{formatPrice(product.priceCents)}</span>
            <Stars rating={product.rating} />
          </p>
        </li>
      ))}
    </ul>
  );
}
