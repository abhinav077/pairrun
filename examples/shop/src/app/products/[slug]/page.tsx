import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';

import { AddToCartButton } from '@/components/AddToCartButton';
import { ProductGallery } from '@/components/ProductGallery';
import { ProductGrid } from '@/components/ProductGrid';
import { Stars } from '@/components/Stars';
import { ViewTracker } from '@/components/ViewTracker';
import { getProduct, listRelatedProducts, listReviews } from '@/lib/catalog';
import { PRODUCT_IMAGE, productImageUrl } from '@/lib/images';
import { formatPrice } from '@/lib/money';
import { isPlanted } from '@/lib/planted';

interface Props {
  params: Promise<{ slug: string }>;
}

const reviewDate = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeZone: 'UTC' });

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const product = await getProduct((await params).slug);
  return { title: product?.name ?? 'Not found' };
}

export default async function ProductPage({ params }: Props) {
  const product = await getProduct((await params).slug);
  if (product === undefined) notFound();
  const [reviews, related] = await Promise.all([
    listReviews(product.id),
    listRelatedProducts(product),
  ]);
  // Planted regression (slow-image): the unoptimised original (1.4 MB) instead
  // of the compressed picture.
  const imageSrc = productImageUrl(product.slug, { original: isPlanted('slow-image') });

  return (
    <>
      <nav aria-label="Breadcrumb" className="breadcrumb">
        <Link href="/" prefetch={false}>
          Shop
        </Link>{' '}
        /{' '}
        <Link href={`/category/${product.category.slug}`} prefetch={false}>
          {product.category.name}
        </Link>
      </nav>

      <div className="product">
        <ProductGallery
          src={imageSrc}
          alt={product.name}
          width={PRODUCT_IMAGE.width}
          height={PRODUCT_IMAGE.height}
        />
        <div className="product-info">
          <h1>{product.name}</h1>
          <Stars rating={product.rating} />
          <p className="price large">{formatPrice(product.priceCents)}</p>
          <p>{product.description}</p>
          <AddToCartButton productId={product.id} />
        </div>
      </div>

      <section className="reviews" aria-labelledby="reviews-title">
        <h2 id="reviews-title">Reviews</h2>
        {reviews.length === 0 ? (
          <p className="muted">No reviews yet.</p>
        ) : (
          <ul>
            {reviews.map((review) => (
              <li key={review.id}>
                <p>
                  <strong>{review.author}</strong>{' '}
                  <span className="stars" role="img" aria-label={`${review.rating} out of 5`}>
                    <span aria-hidden="true">
                      {'★'.repeat(review.rating)}
                      {'☆'.repeat(5 - review.rating)}
                    </span>
                  </span>{' '}
                  <span className="muted">{reviewDate.format(review.createdAt)}</span>
                </p>
                <p>{review.body}</p>
              </li>
            ))}
          </ul>
        )}
      </section>

      {related.length > 0 && (
        <section aria-labelledby="related-title">
          <h2 id="related-title" className="section-title">
            More from {product.category.name}
          </h2>
          <ProductGrid products={related} />
        </section>
      )}

      <ViewTracker productId={product.id} />
    </>
  );
}
