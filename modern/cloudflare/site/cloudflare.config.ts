import { defineConfig, triggers } from 'cf/config'

export default defineConfig({
  worker: {
    name: 'console-lite-site',
    compatibilityDate: '2026-01-01',
    triggers: [triggers.fetch({ pattern: 'consolelite.org/*' })],
  },
})
