// Fills the database with the example shop's data: `npm run seed`.
//
// It wipes the database first, on purpose. Every run must leave exactly the
// same rows with the same ids, so both sides of a pairrun comparison (base and
// PR) start from identical data. The catalog and the reviews are in seed-data.ts.

import path from 'node:path';

import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';

import { categories, orderItems, orders, products, reviews, users } from '../src/db/schema.ts';
import { hashPassword } from '../src/lib/password.ts';
import { CATEGORIES, PRODUCTS, REVIEWS } from './seed-data.ts';

// The one account the shop starts with, for flows that log in.
const DEMO_EMAIL = 'demo@example.com';
const DEMO_NAME = 'Demo Shopper';
const DEMO_PASSWORD = 'pairrun-demo-password';
const DEMO_ADDRESS = '1 Example Street, Springfield';
// Normally every hash gets a random salt. A fixed one keeps the stored hash the same on every run.
const DEMO_PASSWORD_SALT = 'pairrun-seed-salt';

// The demo user's past orders, so their order history isn't empty. `product` is a product slug.
const DEMO_ORDERS = [
  {
    createdAt: '2026-11-02T09:30:00Z',
    items: [
      { product: 'wool-camp-blanket', quantity: 1 },
      { product: 'trail-thermos', quantity: 2 },
    ],
  },
  {
    createdAt: '2026-11-20T16:45:00Z',
    items: [{ product: 'brass-desk-lamp', quantity: 1 }],
  },
];

// pairrun's app.seed_scale (spec §13 A5): this many times the data, so slow queries show. Each
// step above 1 adds ARCHIVE_USERS shoppers with ARCHIVE_ORDERS orders between them, one item
// each. No page lists them: the shop looks the same, only its tables grow. Made in SQL with
// generate_series, so the rows are the same on every run and 200× takes a few seconds.
const ARCHIVE_USERS = 10;
const ARCHIVE_ORDERS = 500;

/** PAIRRUN_SEED_SCALE as a whole number from 1, or 1 when it isn't set. */
function seedScale(): number {
  const text = process.env.PAIRRUN_SEED_SCALE;
  if (text === undefined || text === '') return 1;
  const scale = Number(text);
  if (!Number.isInteger(scale) || scale < 1) {
    throw new Error(`PAIRRUN_SEED_SCALE must be a whole number from 1, not "${text}"`);
  }
  return scale;
}

// Found from this file's own location, so the seed works from any folder.
const MIGRATIONS_FOLDER = path.join(import.meta.dirname, '..', 'drizzle');

/** The row with this slug. A typo in the seed data stops the seed with a clear message. */
function findBySlug<Row extends { slug: string }>(rows: Row[], slug: string): Row {
  const row = rows.find((candidate) => candidate.slug === slug);
  if (!row) throw new Error(`The seed data mentions "${slug}", but no row has that slug`);
  return row;
}

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('DATABASE_URL is not set: copy .env.example to .env, then run the seed again.');
  process.exit(1);
}

// One plain client (not a pool): the seed runs its queries one after another.
const client = new pg.Client({ connectionString: databaseUrl, application_name: 'shop-seed' });
console.log(`Seeding ${client.database} on ${client.host}:${client.port}…`);

try {
  await client.connect();
  const db = drizzle({ client });

  // Drop everything, including Drizzle's record of which migrations it has
  // applied, then build the tables again from the SQL files in drizzle/.
  await client.query(`
    DROP SCHEMA IF EXISTS drizzle CASCADE;
    DROP SCHEMA IF EXISTS public CASCADE;
    CREATE SCHEMA public;
  `);
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });

  // One insert per table, with all its rows at once. The tables are brand new,
  // so ids count up from 1 in the order the rows are listed.
  const categoryRows = await db.insert(categories).values(CATEGORIES).returning();

  const productRows = await db
    .insert(products)
    .values(
      PRODUCTS.map((product) => ({
        slug: product.slug,
        name: product.name,
        description: product.description,
        priceCents: product.priceCents,
        categoryId: findBySlug(categoryRows, product.category).id,
      })),
    )
    .returning();

  await db.insert(reviews).values(
    REVIEWS.map((review) => ({
      productId: findBySlug(productRows, review.product).id,
      author: review.author,
      rating: review.rating,
      body: review.body,
      createdAt: review.createdAt,
    })),
  );

  const [demoUser] = await db
    .insert(users)
    .values({
      email: DEMO_EMAIL,
      name: DEMO_NAME,
      passwordHash: await hashPassword(DEMO_PASSWORD, DEMO_PASSWORD_SALT),
    })
    .returning();
  if (!demoUser) throw new Error('Inserting the demo user returned no row');

  // Each order line stores the product's price, as the shop does at checkout.
  const demoOrders = DEMO_ORDERS.map((order) => {
    const lines = order.items.map((item) => {
      const product = findBySlug(productRows, item.product);
      return { productId: product.id, quantity: item.quantity, priceCents: product.priceCents };
    });
    const totalCents = lines.reduce((sum, line) => sum + line.quantity * line.priceCents, 0);
    return { createdAt: new Date(order.createdAt), lines, totalCents };
  });

  const orderRows = await db
    .insert(orders)
    .values(
      demoOrders.map((order) => ({
        userId: demoUser.id,
        // Seeded orders didn't come from a browser's cart.
        cartId: null,
        name: DEMO_NAME,
        email: DEMO_EMAIL,
        address: DEMO_ADDRESS,
        totalCents: order.totalCents,
        createdAt: order.createdAt,
      })),
    )
    .returning();

  // Postgres returns the new rows in the order they were inserted, so
  // orderRows[i] is the row for demoOrders[i].
  await db.insert(orderItems).values(
    demoOrders.flatMap((order, i) => {
      const orderId = orderRows[i]?.id;
      if (orderId === undefined) throw new Error('Postgres returned fewer orders than inserted');
      return order.lines.map((line) => ({ orderId, ...line }));
    }),
  );

  // The archive (A5): other shoppers' past orders, made after the demo's, so the demo's ids
  // stay 1 and 2. Their passwords can't be used to log in.
  const extra = seedScale() - 1;
  const archiveUsers = extra * ARCHIVE_USERS;
  const archiveOrders = extra * ARCHIVE_ORDERS;
  if (extra > 0) {
    await client.query(
      `INSERT INTO users (email, name, password_hash)
       SELECT 'archive-' || i || '@example.com', 'Archive Shopper ' || i, 'archived'
       FROM generate_series(1, $1::int) AS i ORDER BY i`,
      [archiveUsers],
    );
    await client.query(
      `INSERT INTO orders (user_id, cart_id, name, email, address, total_cents, created_at)
       SELECT u.id, NULL, u.name, u.email, 'Archive Lane ' || (i % 97 + 1),
              500 + (i * 37) % 20000, timestamptz '2025-01-01 00:00:00+00' + i * interval '7 minutes'
       FROM generate_series(1, $1::int) AS i
       JOIN users u ON u.email = 'archive-' || (i % $2::int + 1) || '@example.com'
       ORDER BY i`,
      [archiveOrders, archiveUsers],
    );
    await client.query(
      `INSERT INTO order_items (order_id, product_id, quantity, price_cents)
       SELECT o.id, (o.id % $1::int) + 1, 1, o.total_cents
       FROM orders o WHERE o.address LIKE 'Archive Lane %'`,
      [productRows.length],
    );
  }

  console.log(
    `Seeded ${categoryRows.length} categories, ${productRows.length} products, ` +
      `${REVIEWS.length} reviews, ${1 + archiveUsers} users, ${orderRows.length + archiveOrders} orders.`,
  );
} catch (error) {
  console.error('Seeding failed:', error);
  process.exitCode = 1;
} finally {
  await client.end();
}
