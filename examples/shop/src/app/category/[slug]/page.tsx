import type { Metadata } from 'next';
import { notFound } from 'next/navigation';

import { ProductGrid } from '@/components/ProductGrid';
import { getCategory, listProductsInCategory } from '@/lib/catalog';

interface Props {
  params: Promise<{ slug: string }>;
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const category = await getCategory((await params).slug);
  return { title: category?.name ?? 'Not found' };
}

export default async function CategoryPage({ params }: Props) {
  const category = await getCategory((await params).slug);
  if (category === undefined) notFound();
  const products = await listProductsInCategory(category.id);

  return (
    <>
      <h1 className="page-title">{category.name}</h1>
      <ProductGrid products={products} />
    </>
  );
}
