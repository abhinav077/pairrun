// drizzle-kit reads this to turn src/db/schema.ts into SQL migrations
// (`npm run db:generate`). The seed script applies them.
import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db/schema.ts',
  out: './drizzle',
});
