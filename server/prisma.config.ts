import 'dotenv/config'
import { defineConfig } from 'prisma/config'

// DATABASE_URL is only needed for migrate/seed commands; `prisma generate`
// works without it (CI and Docker builds generate before a database exists).
export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
    seed: 'tsx prisma/seed.ts',
  },
  datasource: {
    url: process.env.DATABASE_URL ?? '',
  },
})
