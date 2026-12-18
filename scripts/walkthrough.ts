import { chromium } from '@playwright/test'
import fs from 'node:fs'

const base = process.env.WALKTHROUGH_URL || 'http://127.0.0.1:8080'
const outDir = '/opt/cursor/artifacts'
fs.mkdirSync(outDir, { recursive: true })

const browser = await chromium.launch()
const ownerCtx = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  recordVideo: { dir: outDir, size: { width: 1440, height: 900 } },
})
const editorCtx = await browser.newContext({ viewport: { width: 1100, height: 800 } })
const owner = await ownerCtx.newPage()
const editor = await editorCtx.newPage()

async function login(page: import('@playwright/test').Page, role: string) {
  await page.goto(base + '/login')
  await page.getByRole('button', { name: role, exact: true }).click()
  await page.getByRole('button', { name: 'Log in' }).click()
  await page.getByRole('heading', { name: 'Workspaces' }).waitFor()
  await page.getByRole('link', { name: 'Acme Classroom' }).click()
  await page.getByRole('link', { name: 'Starter' }).click()
  await page.locator('.cm-content').waitFor()
}

await login(editor, 'Editor')
await login(owner, 'Owner')
await owner.locator('.cm-content').click()
await owner.keyboard.press('Control+Home')
await owner.keyboard.type('live ', { delay: 90 })
await editor.waitForFunction(() => document.querySelector('.cm-content')?.textContent?.includes('live'))
await editor.locator('.cm-content').click()
await editor.keyboard.press('Control+End')
await editor.keyboard.type('\n# seen by both\n', { delay: 40 })
await owner.waitForFunction(() => document.querySelector('.cm-content')?.textContent?.includes('seen by both'))
await owner.waitForTimeout(1600)

await owner.getByRole('button', { name: 'File hello.py' }).click()
await owner.getByRole('button', { name: 'Run', exact: true }).click()
await owner.locator('.output .log').getByText('hello').waitFor({ timeout: 20000 })
await owner.waitForTimeout(1600)

await owner.getByRole('tab', { name: 'Assistant' }).click()
await owner.getByRole('button', { name: 'Send' }).click()
await owner.getByText('Reply ready.').waitFor({ timeout: 20000 })
await owner.waitForTimeout(1800)

await owner.getByRole('tab', { name: 'History' }).click()
await owner.getByRole('button', { name: 'Save checkpoint' }).click()
await owner.getByRole('spinbutton', { name: 'Jump to edit' }).fill('5')
await owner.getByText(/Keystroke/).waitFor()
await owner.waitForTimeout(1800)
await owner.getByRole('button', { name: 'Back to live' }).click()
await owner.locator('.cm-content').waitFor()
await owner.waitForTimeout(1200)

const video = owner.video()
await ownerCtx.close()
await editorCtx.close()
await browser.close()
const saved = await video?.path()
if (saved) {
  const target = `${outDir}/syncforge-walkthrough.webm`
  fs.copyFileSync(saved, target)
  console.log(target)
}
