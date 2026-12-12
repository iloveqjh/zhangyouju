import { chromium, webkit } from 'playwright'
import { readFileSync, statSync, readdirSync } from 'node:fs'
import assert from 'node:assert/strict'
import { preview } from './preview.mjs'
import { createRequire } from 'node:module'

const folder = new URL('./dist/build/mp-weixin/', import.meta.url)
const manifest = JSON.parse(readFileSync(new URL('app.json', folder)))
assert.deepEqual(manifest.subPackages, [{ root: 'subledger', pages: ['index'] }])
const bytes = { main: 0, ledger: 0 }
for (const name of readdirSync(folder, { recursive: true })) {
  const path = name.replaceAll('\\', '/')
  const file = new URL(path, folder)
  if (!statSync(file).isFile()) continue
  const data = readFileSync(file)
  const sub = path.startsWith('subledger/')
  bytes[sub ? 'ledger' : 'main'] += data.length
  if (path.endsWith('.js') && !sub) assert.doesNotMatch(data.toString(), /未分类支出|精确汇总|单笔支出偏高|[0-9]n\b/)
}
for (const module of ['core', 'assistant', 'agent', 'watch', 'memory']) {
  assert.ok(statSync(new URL(`subledger/engine/${module}.js`, folder)).size > 0)
}
console.log('Compiled mp-weixin bytes, including project config', bytes)
const built = createRequire(import.meta.url)('./dist/build/mp-weixin/subledger/channel.js')
const local = new Map()
const channel = built.openChannel({
  identity: () => ({ book: 'sample-a', generation: 1 }),
  storage: { getStorageSync: key => local.get(key), setStorageSync: (key, data) => local.set(key, data) },
  day: () => '2026-12-12',
})
assert.equal(channel.ask('最近三个月餐饮支出').amount, '45.40')
assert.equal(channel.ask('和上个月比').amount, '14.20')
const draft = channel.ask('记一笔 午餐 18.70').draft
channel.confirm(draft.index)
assert.equal(channel.ask('本月支出').amount, '95.00')
assert.equal(channel.ask('记一笔 午餐 18.70').draft.duplicate, true)
assert.throws(() => channel.confirm(draft.index), /重复/)
channel.cancel()
assert.equal(channel.ask('本月支出').amount, '95.00')
channel.close()
console.log('Compiled WeChat channel tested in Node with synthetic storage')

const { url, server } = await preview()
try {
  for (const engine of [chromium, webkit]) {
    const browser = await engine.launch()
    const name = engine.name()
    try {
      const page = await browser.newPage({ viewport: { width: 393, height: 852 }, isMobile: true, hasTouch: true, timezoneId: 'Asia/Shanghai' })
      const errors = [], calls = []
      page.setDefaultTimeout(6000)
      page.on('pageerror', error => errors.push(error.message))
      await page.route('**/*', route => {
        const request = route.request()
        if (request.method() !== 'GET' || !request.url().startsWith(url) || ['fetch', 'xhr'].includes(request.resourceType())) {
          calls.push(request.url().split('?')[0])
          return route.abort()
        }
        return route.continue()
      })
      const shot = async label => {
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
        if (process.env.LEDGER_SHOTS) await page.screenshot({ path: process.env.LEDGER_SHOTS + '/' + name + '-' + label + '.png' })
      }
      await page.clock.install({ time: new Date('2026-12-12T10:00:00+08:00') })
      const text = value => page.getByText(value, { exact: true }).first()
      const tap = value => page.getByText(value, { exact: true }).filter({ visible: true }).first().tap()
      const send = async input => {
        await page.waitForFunction(() => document.querySelector('input')?.value === '')
        await page.locator('input').fill(input)
        await tap('发送')
      }
      try {
        await page.goto(url)
        await text('进入演示账本 A').waitFor()
        await shot('home')
        await tap('进入演示账本 A')
        await text('¥76.30').waitFor()
        await shot('ledger')
        await tap('近三月餐饮')
        await text('¥45.40').waitFor()
        await send('和上个月比呢？')
        await text('¥14.20').waitFor()
        await send('记一笔 午餐 18.70')
        await text('确认记账').waitFor()
        assert.equal(await text('近三月餐饮').count(), 0)
        assert.equal(await text('发送').count(), 0)
        await shot('draft')
        await tap('取消')
        await text('¥76.30').waitFor()
        await send('记一笔 午餐 18.70')
        await tap('确认记账')
        await text('¥95.00').waitFor()
        await page.locator('input').fill('记一笔 午餐 18.70')
        await page.locator('input').press('Enter')
        await text('今天已有同商户、同方向、同金额的记录。').waitFor()
        const confirm = page.locator('uni-button[disabled]', { hasText: '确认记账' })
        await confirm.waitFor()
        await tap('我已核对，这是另一笔')
        await confirm.waitFor({ state: 'detached' })
        await tap('取消')
        await text('¥95.00').waitFor()
        await send('记一笔 午餐 18.70')
        await confirm.waitFor()
        await tap('我已核对，这是另一笔')
        await tap('确认记账')
        await text('¥113.70').waitFor()
        await tap('退出账本')
        await tap('进入空白账本 B')
        await text('¥0.00').waitFor()
        assert.equal(await text('午餐').count(), 0)
        await tap('退出账本')
        await tap('进入演示账本 A')
        await text('¥113.70').waitFor()
        await page.reload()
        await text('返回选择账本').waitFor()
        assert.equal(await text('¥113.70').count(), 0)
        assert.deepEqual(errors, [])
        assert.deepEqual(calls, [])
        console.log(name, 'H5 ledger, follow-up, preview/cancel, confirm, isolation, reload lock, no network data OK')
      } catch (error) {
        console.error((await page.locator('body').innerText()).slice(0, 320), errors, calls)
        throw error
      }
    } finally { await browser.close() }
  }
} finally { server.close() }
