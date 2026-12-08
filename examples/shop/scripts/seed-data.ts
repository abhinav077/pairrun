// The example shop's data, used by scripts/seed.ts. The catalog is written out
// by hand. The reviews are put together from a few fixed pieces by a seeded
// random number generator, so they look varied but come out exactly the same
// on every run.

export const CATEGORIES = [
  { slug: 'kitchen', name: 'Kitchen' },
  { slug: 'outdoors', name: 'Outdoors' },
  { slug: 'desk', name: 'Desk' },
  { slug: 'home', name: 'Home' },
];

// Prices are in cents. `category` is the slug of one of the categories above.
export const PRODUCTS = [
  {
    slug: 'enamel-coffee-pot',
    name: 'Enamel Coffee Pot',
    priceCents: 3400,
    category: 'kitchen',
    description: 'A speckled enamel pot that brews six cups on the stove or over a campfire.',
  },
  {
    slug: 'walnut-cutting-board',
    name: 'Walnut Cutting Board',
    priceCents: 5800,
    category: 'kitchen',
    description: 'Solid walnut, oiled by hand, with a groove around the edge to catch the juices.',
  },
  {
    slug: 'stoneware-mug-set',
    name: 'Stoneware Mug Set',
    priceCents: 4200,
    category: 'kitchen',
    description:
      'Four glazed stoneware mugs that keep coffee warm and stack neatly in the cupboard.',
  },
  {
    slug: 'cast-iron-skillet',
    name: 'Cast Iron Skillet',
    priceCents: 4800,
    category: 'kitchen',
    description:
      'A pre-seasoned ten-inch skillet that goes from stove to oven and lasts for years.',
  },
  {
    slug: 'linen-tea-towels',
    name: 'Linen Tea Towels',
    priceCents: 2200,
    category: 'kitchen',
    description: 'A set of three soft linen towels that dry glasses without leaving lint behind.',
  },
  {
    slug: 'copper-measuring-cups',
    name: 'Copper Measuring Cups',
    priceCents: 2900,
    category: 'kitchen',
    description:
      'Four nesting copper cups, from a quarter cup to a full cup, that look good on a hook.',
  },
  {
    slug: 'waxed-canvas-backpack',
    name: 'Waxed Canvas Backpack',
    priceCents: 12900,
    category: 'outdoors',
    description:
      'A roomy waxed canvas pack with leather straps that shrugs off rain and ages well.',
  },
  {
    slug: 'wool-camp-blanket',
    name: 'Wool Camp Blanket',
    priceCents: 8900,
    category: 'outdoors',
    description: 'A thick wool blanket for cold nights by the fire or lazy Sundays on the sofa.',
  },
  {
    slug: 'insulated-water-bottle',
    name: 'Insulated Water Bottle',
    priceCents: 3200,
    category: 'outdoors',
    description: 'Keeps water cold for a whole day and fits in most cup holders and bike cages.',
  },
  {
    slug: 'folding-lantern',
    name: 'Folding Lantern',
    priceCents: 2700,
    category: 'outdoors',
    description: 'A collapsible LED lantern that charges over USB and folds flat in your bag.',
  },
  {
    slug: 'trail-thermos',
    name: 'Trail Thermos',
    priceCents: 3800,
    category: 'outdoors',
    description: 'A slim steel thermos that keeps coffee hot through a long morning on the trail.',
  },
  {
    slug: 'packable-camp-chair',
    name: 'Packable Camp Chair',
    priceCents: 6400,
    category: 'outdoors',
    description: 'A light folding chair that packs into its own bag and sets up in under a minute.',
  },
  {
    slug: 'brass-desk-lamp',
    name: 'Brass Desk Lamp',
    priceCents: 9600,
    category: 'desk',
    description:
      'A solid brass lamp with an adjustable arm and a warm light that is easy on the eyes.',
  },
  {
    slug: 'leather-notebook-cover',
    name: 'Leather Notebook Cover',
    priceCents: 4500,
    category: 'desk',
    description:
      'A leather cover for A5 notebooks, with a loop for your pen and a pocket for cards.',
  },
  {
    slug: 'oak-monitor-stand',
    name: 'Oak Monitor Stand',
    priceCents: 7400,
    category: 'desk',
    description: 'Lifts your screen to eye level and leaves room for the keyboard underneath.',
  },
  {
    slug: 'ceramic-pen-cup',
    name: 'Ceramic Pen Cup',
    priceCents: 1800,
    category: 'desk',
    description: 'A small glazed cup that keeps pens, pencils and scissors in one place.',
  },
  {
    slug: 'felt-desk-mat',
    name: 'Felt Desk Mat',
    priceCents: 3600,
    category: 'desk',
    description: 'A wool felt mat that protects your desk and gives your mouse a smooth surface.',
  },
  {
    slug: 'mechanical-pencil',
    name: 'Mechanical Pencil',
    priceCents: 2400,
    category: 'desk',
    description: 'A weighted metal pencil with 0.5 mm lead and a grip that stays comfortable.',
  },
  {
    slug: 'wool-throw-pillow',
    name: 'Wool Throw Pillow',
    priceCents: 3900,
    category: 'home',
    description: 'A woven wool cover with a feather insert, for the sofa or a reading chair.',
  },
  {
    slug: 'hand-poured-candle',
    name: 'Hand-poured Candle',
    priceCents: 2600,
    category: 'home',
    description: 'Soy wax poured by hand in small batches, with a soft scent of cedar and orange.',
  },
  {
    slug: 'rattan-storage-basket',
    name: 'Rattan Storage Basket',
    priceCents: 4400,
    category: 'home',
    description: 'A handwoven rattan basket for blankets, toys or a pile of magazines.',
  },
  {
    slug: 'glass-water-carafe',
    name: 'Glass Water Carafe',
    priceCents: 3100,
    category: 'home',
    description:
      'A clear glass carafe whose tumbler doubles as its lid, made for the bedside table.',
  },
  {
    slug: 'terracotta-planter',
    name: 'Terracotta Planter',
    priceCents: 2800,
    category: 'home',
    description:
      'An unglazed clay pot with a drainage hole and a saucer, for herbs or houseplants.',
  },
  {
    slug: 'cotton-bath-towel',
    name: 'Cotton Bath Towel',
    priceCents: 3500,
    category: 'home',
    description: 'A thick, absorbent towel in combed cotton that gets softer with every wash.',
  },
];

// The pieces reviews are made from.
const REVIEW_AUTHORS = [
  'Maya',
  'Leo',
  'Priya',
  'Tom',
  'Sofia',
  'Jonas',
  'Amara',
  'Ben',
  'Lena',
  'Omar',
  'Hannah',
  'Kenji',
];

// Mostly 4s and 5s, like a real shop, with the odd 3 or 2.
const RATINGS = [5, 5, 5, 5, 5, 4, 4, 4, 4, 3, 3, 2];

// Texts that fit any product: happy ones for 4 or 5 stars, lukewarm ones for 2 or 3.
const HAPPY_TEXTS = [
  'Exactly what I hoped for.',
  'Lovely quality, and it arrived quickly.',
  'Even nicer in person than in the photos.',
  'Bought it as a gift and ended up keeping it.',
  'Well made. Feels like it will last for years.',
  'I use it every day and still love it.',
  'Simple, sturdy and good value for the money.',
  'My second one. Still just as good.',
];
const LUKEWARM_TEXTS = [
  'Nice, but a little smaller than I expected.',
  'Does the job, though I expected more for the price.',
  'Arrived with a small scratch. Fine otherwise.',
  'Perfectly fine, nothing special.',
];

// Any fixed number works. Changing it gives a different, but still repeatable, set of reviews.
const RANDOM_SEED = 20260105;
const FIRST_REVIEW_AT = Date.parse('2026-01-05T10:00:00Z');
const DAY_MS = 24 * 60 * 60 * 1000;

/** mulberry32, a tiny random number generator: the same seed always gives the same numbers. */
function mulberry32(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Used instead of Math.random(), which would give different reviews on every run.
const random = mulberry32(RANDOM_SEED);

/** A whole number from min to max, both included. */
function randomInt(min: number, max: number): number {
  return min + Math.floor(random() * (max - min + 1));
}

/** One item from the list. */
function pick<T>(items: T[]): T {
  const item = items[randomInt(0, items.length - 1)];
  if (item === undefined) throw new Error('pick() needs a list with at least one item');
  return item;
}

/** A copy of the list in random order. */
function shuffle<T>(items: T[]): T[] {
  return items
    .map((item) => ({ item, key: random() }))
    .sort((a, b) => a.key - b.key)
    .map(({ item }) => item);
}

// 3 to 8 reviews per product. `product` is the product's slug.
export const REVIEWS = PRODUCTS.flatMap((product) => {
  const count = randomInt(3, 8);
  // Shuffling the names and taking the first few means nobody reviews the same product twice.
  const reviews = shuffle(REVIEW_AUTHORS)
    .slice(0, count)
    .map((author) => {
      const rating = pick(RATINGS);
      return {
        product: product.slug,
        author,
        rating,
        body: pick(rating >= 4 ? HAPPY_TEXTS : LUKEWARM_TEXTS),
        createdAt: new Date(FIRST_REVIEW_AT + randomInt(0, 300) * DAY_MS),
      };
    });
  // Oldest first, so a product's review ids go up with their dates.
  return reviews.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
});
