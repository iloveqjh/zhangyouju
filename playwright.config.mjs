import { defineConfig } from '@playwright/test';

const host = '127.0.0.1';
const port = 43713;

export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.pw.mjs',
  use: {
    baseURL: `http://${host}:${port}`,
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    channel: process.env.LEDGER_TEST_BROWSER_CHANNEL || undefined,
    trace: 'retain-on-failure',
  },
  webServer: {
    command: 'node server.mjs',
    url: `http://${host}:${port}/healthz`,
    env: { LEDGER_HOST: host, LEDGER_PORT: String(port), LEDGER_DB: ':memory:',
      LEDGER_ASSISTANT_ENABLED: '0', LEDGER_COMPANY_AI_ENABLED: '0', LEDGER_COMPANY_BACKUP_HTTP: '0',
      LEDGER_BOOTSTRAP_TOKEN: 'synthetic-platform-test-bootstrap-0001' },
    reuseExistingServer: false,
  },
});
