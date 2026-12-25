import { defineConfig } from 'vitest/config'
import { cloudflareTest } from '@cloudflare/vitest-pool-workers'

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.example.jsonc' },
      miniflare: {
        bindings: {
          DSH_SERVER_ACCOUNT: 'maid@example.com',
          DSH_SERVER_PASSWORD: 'correct-horse-battery',
          DSH_SERVER_PUBLIC_URL: 'https://remote.test',
          // Cloudflare Realtime TURN provider: exercises the credentials route
          // and capability advertisement without a real coturn deployment.
          DSH_SERVER_CLOUDFLARE_TURN_KEY_ID: 'test-key',
          DSH_SERVER_CLOUDFLARE_TURN_API_TOKEN: 'test-token',
        },
      },
    }),
  ],
  test: { include: ['test/**/*.test.ts'] },
})
