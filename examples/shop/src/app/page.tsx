import { ProductGrid } from '@/components/ProductGrid';
import { PromoBanner } from '@/components/PromoBanner';
import { listProducts } from '@/lib/catalog';
import { HERO, heroImageUrl } from '@/lib/images';
import { isPlanted } from '@/lib/planted';

export default async function HomePage() {
  const products = await listProducts();
  // Planted regression (slow-image): links the unoptimised original (1.7 MB)
  // instead of the compressed picture, so the biggest thing on the page loads slowly.
  const heroSrc = heroImageUrl({ original: isPlanted('slow-image') });

  return (
    <>
      <PromoBanner />
      <section className="hero">
        <img
          className="hero-image"
          src={heroSrc}
          width={HERO.width}
          height={HERO.height}
          alt=""
          fetchPriority="high"
        />
        <div className="hero-text">
          <h1>Good things for every day</h1>
          <p>Kitchen, outdoor, desk and home goods, made to last.</p>
        </div>
      </section>
      <h2 className="section-title">All products</h2>
      <ProductGrid products={products} />
    </>
  );
}
