// Reading products, categories and reviews.

import { and, asc, avg, count, desc, eq, inArray, ne } from 'drizzle-orm';
import { cache } from 'react';

import { db } from '@/db';
import { categories, products, reviews } from '@/db/schema';
import { isSlug } from '@/lib/ids';
import { isPlanted } from '@/lib/planted';

export interface Category {
  id: number;
  slug: string;
  name: string;
}

export interface Rating {
  /** 0 when there are no reviews. */
  average: number;
  count: number;
}

export interface ProductSummary {
  id: number;
  slug: string;
  name: string;
  priceCents: number;
  rating: Rating;
}

export interface Product extends ProductSummary {
  description: string;
  category: Category;
}

export interface Review {
  id: number;
  author: string;
  rating: number;
  body: string;
  createdAt: Date;
}

const summaryColumns = {
  id: products.id,
  slug: products.slug,
  name: products.name,
  priceCents: products.priceCents,
};

/** `cache` runs this once per request, however many components ask. */
export const listCategories = cache(async (): Promise<Category[]> => {
  return db.select().from(categories).orderBy(asc(categories.id));
});

export const getCategory = cache(async (slug: string): Promise<Category | undefined> => {
  if (!isSlug(slug)) return undefined;
  const [category] = await db.select().from(categories).where(eq(categories.slug, slug));
  return category;
});

export async function listProducts(): Promise<ProductSummary[]> {
  const rows = await db.select(summaryColumns).from(products).orderBy(asc(products.id));
  return withRatings(rows);
}

export async function listProductsInCategory(categoryId: number): Promise<ProductSummary[]> {
  const rows = await db
    .select(summaryColumns)
    .from(products)
    .where(eq(products.categoryId, categoryId))
    .orderBy(asc(products.id));
  return withRatings(rows);
}

/** `cache`: the page and its metadata both ask, but it runs once per request. */
export const getProduct = cache(async (slug: string): Promise<Product | undefined> => {
  if (!isSlug(slug)) return undefined;
  const [row] = await db
    .select({ ...summaryColumns, description: products.description, category: categories })
    .from(products)
    .innerJoin(categories, eq(categories.id, products.categoryId))
    .where(eq(products.slug, slug));
  if (row === undefined) return undefined;
  const [product] = await withRatings([row]);
  return product;
});

/** Other products from the same category. */
export async function listRelatedProducts(product: Product, limit = 4): Promise<ProductSummary[]> {
  const rows = await db
    .select(summaryColumns)
    .from(products)
    .where(and(eq(products.categoryId, product.category.id), ne(products.id, product.id)))
    .orderBy(asc(products.id))
    .limit(limit);
  return withRatings(rows);
}

export async function listReviews(productId: number, limit = 5): Promise<Review[]> {
  return db
    .select({
      id: reviews.id,
      author: reviews.author,
      rating: reviews.rating,
      body: reviews.body,
      createdAt: reviews.createdAt,
    })
    .from(reviews)
    .where(eq(reviews.productId, productId))
    .orderBy(desc(reviews.createdAt), desc(reviews.id))
    .limit(limit);
}

async function withRatings<T extends { id: number }>(
  rows: T[],
): Promise<(T & { rating: Rating })[]> {
  const ratings = await ratingsFor(rows.map((row) => row.id));
  return rows.map((row) => ({ ...row, rating: ratings.get(row.id) ?? { average: 0, count: 0 } }));
}

/** Average rating and review count for each product, in one query. */
async function ratingsFor(productIds: number[]): Promise<Map<number, Rating>> {
  if (productIds.length === 0) return new Map();
  // Planted regression (n-plus-one): one query per product instead of one for all.
  if (isPlanted('n-plus-one')) return ratingsOneByOne(productIds);
  const rows = await db
    .select({ productId: reviews.productId, average: avg(reviews.rating), count: count() })
    .from(reviews)
    .where(inArray(reviews.productId, productIds))
    .groupBy(reviews.productId);
  return new Map(rows.map((row) => [row.productId, toRating(row)]));
}

/** The planted N+1 version of ratingsFor: a separate query for each product, one after another. */
async function ratingsOneByOne(productIds: number[]): Promise<Map<number, Rating>> {
  const ratings = new Map<number, Rating>();
  for (const productId of productIds) {
    const [row] = await db
      .select({ average: avg(reviews.rating), count: count() })
      .from(reviews)
      .where(eq(reviews.productId, productId));
    if (row) ratings.set(productId, toRating(row));
  }
  return ratings;
}

function toRating(row: { average: string | null; count: number }): Rating {
  return { average: Number(row.average ?? 0), count: row.count };
}
