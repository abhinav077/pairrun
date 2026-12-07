import { ProductGrid } from '@/components/ProductGrid';
import { PromoBanner } from '@/components/PromoBanner';
import { listProducts } from '@/lib/catalog';
import { HERO, heroImageUrl } from '@/lib/images';

export default async function HomePage() {
  const products = await listProducts();

  return (
    <>
      <PromoBanner />
      <section className="hero">
        <img
          className="hero-image"
          src={heroImageUrl()}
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
