import { expect, test, type Page } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import fs from 'node:fs'

const shots = '/opt/cursor/artifacts'
fs.mkdirSync(shots, { recursive: true })

async function criticalAxe(page: Page, name: string) {
  const results = await new AxeBuilder({ page }).exclude('.cm-editor').analyze()
  const critical = results.violations.filter((item) => item.impact === 'critical')
  const serious = results.violations.filter((item) => item.impact === 'serious')
  console.log(name, [...critical, ...serious].map((item) => `${item.impact} ${item.id}: ${item.help}`))
  expect(critical, JSON.stringify(critical.map((item) => ({ id: item.id, nodes: item.nodes.slice(0, 2) })), null, 2)).toEqual([])
  return serious
}

async function login(page: Page, role: 'Owner' | 'Editor' | 'Viewer') {
  await page.goto('/login')
  await page.getByRole('button', { name: role, exact: true }).click()
  await page.getByRole('button', { name: 'Log in' }).click()
  await expect(page.getByRole('heading', { name: 'Workspaces' })).toBeVisible()
}

test('two people edit, run, ask, and restore', async ({ browser }) => {
  const owner = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  const editor = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  const ownerPage = await owner.newPage()
  const editorPage = await editor.newPage()

  await ownerPage.goto('/')
  await criticalAxe(ownerPage, 'landing')
  await ownerPage.screenshot({ path: `${shots}/01-landing.png`, fullPage: true })

  await login(ownerPage, 'Owner')
  await criticalAxe(ownerPage, 'workspaces')
  await ownerPage.getByRole('link', { name: 'Acme Classroom' }).click()
  await ownerPage.getByRole('link', { name: 'Starter' }).click()
  await expect(ownerPage.locator('.cm-content')).toContainText('greet')
  await ownerPage.screenshot({ path: `${shots}/02-ide-owner.png` })
  await criticalAxe(ownerPage, 'ide')

  await login(editorPage, 'Editor')
  await editorPage.getByRole('link', { name: 'Acme Classroom' }).click()
  await editorPage.getByRole('link', { name: 'Starter' }).click()
  await expect(editorPage.locator('.cm-content')).toContainText('greet')

  await ownerPage.locator('.cm-content').click()
  await ownerPage.keyboard.press('Control+Home')
  await ownerPage.keyboard.type('TOGETHER ')
  await expect(editorPage.locator('.cm-content')).toContainText('TOGETHER')
  await expect(editorPage.getByText('Owner', { exact: false }).first()).toBeVisible()
  await editorPage.screenshot({ path: `${shots}/03-live-edit.png` })

  await ownerPage.getByRole('button', { name: 'File hello.py' }).click()
  await expect(ownerPage.locator('.cm-content')).toContainText('hello')
  await ownerPage.getByRole('button', { name: 'Run', exact: true }).click()
  await expect(ownerPage.locator('.output .log').first()).toContainText('hello', { timeout: 20_000 })
  await ownerPage.screenshot({ path: `${shots}/04-run.png` })

  await ownerPage.getByRole('tab', { name: 'Assistant' }).click()
  await ownerPage.getByRole('button', { name: 'Send' }).click()
  await expect(ownerPage.getByRole('button', { name: /utils\.py/ })).toBeVisible({ timeout: 20_000 })
  await expect(ownerPage.getByText('Reply ready.')).toBeVisible()
  await ownerPage.screenshot({ path: `${shots}/05-assistant.png` })

  await ownerPage.getByRole('tab', { name: 'History' }).click()
  await ownerPage.getByRole('button', { name: 'Save checkpoint' }).click()
  await expect(ownerPage.getByText('Before class')).toBeVisible()
  const jump = ownerPage.getByRole('spinbutton', { name: 'Jump to edit' })
  await jump.fill('5')
  await expect(ownerPage.getByText(/Keystroke/)).toBeVisible()
  await expect(ownerPage.locator('.replay')).toContainText('print')
  await ownerPage.screenshot({ path: `${shots}/06-history.png` })
  await ownerPage.getByRole('button', { name: 'Restore', exact: true }).last().click()
  await expect(ownerPage.getByText(/Restored/)).toBeVisible()
  await expect(ownerPage.locator('.cm-content')).toContainText('hello')

  await editor.close()
  await owner.close()
})

test('login and editor stay usable on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await login(page, 'Viewer')
  await page.screenshot({ path: `${shots}/07-mobile-workspaces.png`, fullPage: true })
  await page.getByRole('link', { name: 'Acme Classroom' }).click()
  await page.getByRole('link', { name: 'Starter' }).click()
  await page.getByRole('tab', { name: 'Editor' }).click()
  await expect(page.locator('.cm-content')).toBeVisible()
  await expect(page.getByText('You are a viewer')).toBeVisible()
  await page.screenshot({ path: `${shots}/08-mobile-ide.png` })
  await criticalAxe(page, 'mobile-ide')
})

test('dashboard shows owner data', async ({ page }) => {
  await login(page, 'Owner')
  await page.getByRole('link', { name: 'Acme Classroom' }).click()
  await page.getByRole('link', { name: 'Owner dashboard and audit log' }).click()
  await expect(page.getByRole('heading', { name: 'Runs today' })).toBeVisible()
  await expect(page.getByText('presence.join').first()).toBeVisible()
  await page.screenshot({ path: `${shots}/09-dashboard.png`, fullPage: true })
  await criticalAxe(page, 'dashboard')
})
