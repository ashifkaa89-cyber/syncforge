import { afterAll, beforeAll, expect, it } from 'vitest'
import { DEMO } from '../src/server/demo.js'
import { authed, boot, login, SyncClient, waitFor } from './helpers.js'

let running: Awaited<ReturnType<typeof boot>>
beforeAll(async () => { running = await boot() })
afterAll(async () => { await running?.close() })

it('CHECK 1 signs up, verifies, logs in, and logs out', async () => {
  const call = authed(running.baseUrl, '')
  const email = `new.${Date.now()}@example.com`
  const signup = await call('POST', '/api/auth/signup', { email, password: 'correct-horse', name: 'New User' })
  expect(signup.status).toBe(201)
  expect(signup.json.devUrl).toContain('/verify?token=')
  const blocked = await call('POST', '/api/auth/login', { email, password: 'correct-horse' })
  expect(blocked.status).toBe(403)
  const token = new URL(signup.json.devUrl).searchParams.get('token')
  const verified = await call('POST', '/api/auth/verify', { token })
  expect(verified.status).toBe(200)
  const again = await call('POST', '/api/auth/verify', { token })
  expect(again.status).toBe(400)
  const session = await login(running.baseUrl, email, 'correct-horse')
  expect(session.status).toBe(200)
  const me = await authed(running.baseUrl, session.cookie)('GET', '/api/auth/me')
  expect(me.json.user.email).toBe(email)
  const out = await authed(running.baseUrl, session.cookie)('POST', '/api/auth/logout')
  expect(out.status).toBe(200)
  const after = await authed(running.baseUrl, session.cookie)('GET', '/api/auth/me')
  expect(after.status).toBe(401)
})

it('CHECK 2 reports the GitHub OAuth secrets when they are not configured', async () => {
  const res = await fetch(running.baseUrl + '/api/auth/github', { redirect: 'manual' })
  expect(res.status).toBeGreaterThanOrEqual(300)
  expect(res.headers.get('location')).toContain('github_unconfigured')
  const config = await fetch(running.baseUrl + '/api/config').then((r) => r.json())
  expect(config.missingSecrets).toEqual(expect.arrayContaining(['GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET']))
})

it('resets a password with a single-use token', async () => {
  const call = authed(running.baseUrl, '')
  const email = `reset.${Date.now()}@example.com`
  const signup = await call('POST', '/api/auth/signup', { email, password: 'correct-horse', name: 'Reset' })
  const token = new URL(signup.json.devUrl).searchParams.get('token')
  await call('POST', '/api/auth/verify', { token })
  const forgot = await call('POST', '/api/auth/forgot', { email })
  expect(forgot.json.devUrl).toContain('/reset?token=')
  const resetToken = new URL(forgot.json.devUrl).searchParams.get('token')
  const reset = await call('POST', '/api/auth/reset', { token: resetToken, password: 'new-password-2' })
  expect(reset.status).toBe(200)
  expect((await login(running.baseUrl, email, 'correct-horse')).status).toBe(401)
  expect((await login(running.baseUrl, email, 'new-password-2')).status).toBe(200)
  expect((await call('POST', '/api/auth/reset', { token: resetToken, password: 'third-password' })).status).toBe(400)
})

it('CHECK 4 rejects cross-workspace file reads', async () => {
  const owner = await login(running.baseUrl, DEMO.owner.email, DEMO.owner.password)
  const other = authed(running.baseUrl, '')
  const email = `other.${Date.now()}@example.com`
  const signup = await other('POST', '/api/auth/signup', { email, password: 'correct-horse', name: 'Other' })
  await other('POST', '/api/auth/verify', { token: new URL(signup.json.devUrl).searchParams.get('token') })
  const session = await login(running.baseUrl, email, 'correct-horse')
  const a = authed(running.baseUrl, owner.cookie)
  const b = authed(running.baseUrl, session.cookie)
  const ws = await a('POST', '/api/workspaces', { name: 'Secret Lab' })
  const project = await a('POST', `/api/workspaces/${ws.json.workspace.id}/projects`, { name: 'Hidden' })
  const file = await a('POST', `/api/projects/${project.json.project.id}/files`, { name: 'secret.txt', type: 'file', content: 'top secret' })
  const stolen = await b('GET', `/api/files/${file.json.file.id}`)
  expect(stolen.status).toBe(403)
  const still = await a('GET', `/api/files/${file.json.file.id}`)
  expect(still.json.content).toBe('top secret')
  const projects = await b('GET', `/api/workspaces/${ws.json.workspace.id}/projects`)
  expect(projects.status).toBe(403)
})

it('CHECK 3 rejects a viewer websocket edit and leaves the document unchanged', async () => {
  const owner = await login(running.baseUrl, DEMO.owner.email, DEMO.owner.password)
  const viewer = await login(running.baseUrl, DEMO.viewer.email, DEMO.viewer.password)
  const call = authed(running.baseUrl, owner.cookie)
  const workspaces = await call('GET', '/api/workspaces')
  const projects = await call('GET', `/api/workspaces/${workspaces.json.workspaces[0].id}/projects`)
  const project = projects.json.projects[0]
  const file = await call('POST', `/api/projects/${project.id}/files`, { name: 'guard.txt', type: 'file', content: 'safe' })
  const viewerCall = authed(running.baseUrl, viewer.cookie)
  const denied = await viewerCall('PUT', `/api/projects/${project.id}/files/${file.json.file.id}/content`, { content: 'hacked' })
  expect(denied.status).toBe(403)
  const run = await viewerCall('POST', `/api/projects/${project.id}/run`, { fileId: file.json.file.id })
  expect(run.status).toBe(403)
  const client = new SyncClient(`${running.baseUrl.replace('http', 'ws')}/ws?projectId=${project.id}`, viewer.cookie)
  await client.connect()
  await waitFor(async () => client.doc.getText('c:' + file.json.file.id).toString() === 'safe')
  client.doc.getText('c:' + file.json.file.id).insert(0, 'HACK')
  await waitFor(async () => client.json.some((msg) => msg.code === 'forbidden'))
  await new Promise((resolve) => setTimeout(resolve, 150))
  const after = await call('GET', `/api/files/${file.json.file.id}`)
  expect(after.json.content).toBe('safe')
  client.close()
})

it('CHECK 5 revokes an invite and disconnects the guest; CHECK 6 rejects an expired invite', async () => {
  const owner = await login(running.baseUrl, DEMO.owner.email, DEMO.owner.password)
  const call = authed(running.baseUrl, owner.cookie)
  const workspaces = await call('GET', '/api/workspaces')
  const workspaceId = workspaces.json.workspaces[0].id
  const projects = await call('GET', `/api/workspaces/${workspaceId}/projects`)
  const projectId = projects.json.projects[0].id
  const invite = await call('POST', `/api/workspaces/${workspaceId}/invites`, { role: 'guest', projectId, expiresInSec: 3600, maxUses: 2 })
  expect(invite.status).toBe(201)
  const token = invite.json.invite.url.split('/invite/')[1]
  const guest = await authed(running.baseUrl, '')('POST', `/api/invites/${token}/guest`, { name: 'Guest One' })
  expect(guest.status).toBe(201)
  const setCookie = guest.headers.get('set-cookie') || ''
  const cookie = setCookie.split(';')[0]
  const client = new SyncClient(`${running.baseUrl.replace('http', 'ws')}/ws?projectId=${projectId}`, cookie)
  await client.connect()
  await waitFor(async () => client.json.some((msg) => msg.type === 'hello'))
  const started = Date.now()
  const revoked = await call('POST', `/api/workspaces/${workspaceId}/invites/${invite.json.invite.id}/revoke`)
  expect(revoked.status).toBe(200)
  await waitFor(async () => client.closed, 5000)
  expect(Date.now() - started).toBeLessThan(5000)
  const again = await authed(running.baseUrl, '')('POST', `/api/invites/${token}/guest`, { name: 'Guest Two' })
  expect(again.status).toBe(410)

  const second = await call('POST', `/api/workspaces/${workspaceId}/invites`, { role: 'editor', expiresInSec: 60, maxUses: 1 })
  const secondToken = second.json.invite.url.split('/invite/')[1]
  running.db.prepare('UPDATE invites SET expires_at=? WHERE id=?').run(Date.now() - 1000, second.json.invite.id)
  const expired = await call('GET', `/api/invites/${secondToken}`)
  expect(expired.status).toBe(410)
  expect(expired.json.error).toMatch(/expired/i)
})
