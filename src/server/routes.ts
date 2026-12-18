import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import type { Express, Request, Response } from 'express'
import * as Y from 'yjs'
import { createPatch } from 'diff'
import { applySuggestion, completeFromProject, estimateTokens, localAnswer, retrieve, streamOpenAI, streamText, suggestionPatch, aiMode } from './ai.js'
import { fileAccess, projectAccess, requireUser, assertMember, readCookie } from './access.js'
import { checkPassword, consumeEmailToken, createSession, destroySession, hashPassword, issueEmailToken, sendMail, SESSION_COOKIE, smtpConfigured } from './auth.js'
import { audit } from './db.js'
import { DEMO } from './demo.js'
import { historyFrame, maxSeq, mergePreview, textsByPath } from './history.js'
import { createNode, deleteNode, getFileContent, listFiles, previewLineEdit, setFileContent, updateMeta } from '../shared/files.js'
import { languageFromName, LIMITS, startSandbox } from './sandbox.js'
import type { Ctx } from './ctx.js'
import { canEdit, colorFor, HttpError, id, log, now, randomToken, recentErrors, validEmail, validSegment } from './util.js'

const execFileAsync = promisify(execFile)

function wrap(fn: (req: Request, res: Response) => Promise<unknown> | unknown) {
  return (req: Request, res: Response, next: (err?: unknown) => void) => Promise.resolve(fn(req, res)).catch(next)
}

function sessionCookie(res: Response, req: Request, token: string) {
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: Boolean(req.secure),
    path: '/',
    maxAge: 7 * 24 * 60 * 60 * 1000,
  })
}

function baseUrl(req: Request) {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/$/, '')
  return `${req.protocol}://${req.get('host')}`
}

function publicUser(user: any) {
  return { id: user.id, email: user.email, name: user.name, verified: Boolean(user.verified_at), github: Boolean(user.github_id) }
}

async function deliverLink(ctx: Ctx, email: string, subject: string, url: string) {
  const mail = await sendMail(ctx.db, email, subject, `${subject}\n\n${url}\n\nThis link expires and works once.\n`)
  return mail.delivered ? {} : { devUrl: url }
}

export function registerRoutes(app: Express, ctx: Ctx) {
  app.get('/health', (_req, res) => {
    res.json({ ok: true, time: now(), connections: ctx.hub.connectionCount() })
  })

  app.get('/metrics', (_req, res) => {
    const body = [
      '# HELP syncforge_ws_connections Active collaboration sockets',
      '# TYPE syncforge_ws_connections gauge',
      `syncforge_ws_connections ${ctx.hub.connectionCount()}`,
      '# HELP syncforge_runs_total Code runs started',
      '# TYPE syncforge_runs_total counter',
      `syncforge_runs_total ${ctx.metrics.runs}`,
      '# HELP syncforge_edits_total Persisted document updates',
      '# TYPE syncforge_edits_total counter',
      `syncforge_edits_total ${ctx.hub.edits}`,
      '# HELP syncforge_errors_total Logged server errors',
      '# TYPE syncforge_errors_total counter',
      `syncforge_errors_total ${ctx.metrics.errors}`,
      '',
    ].join('\n')
    res.type('text/plain').send(body)
  })

  app.get('/api/config', (_req, res) => {
    const missing = [
      !process.env.GITHUB_CLIENT_ID ? 'GITHUB_CLIENT_ID' : '',
      !process.env.GITHUB_CLIENT_SECRET ? 'GITHUB_CLIENT_SECRET' : '',
      !process.env.OPENAI_API_KEY ? 'OPENAI_API_KEY' : '',
      !process.env.SMTP_HOST ? 'SMTP_HOST' : '',
    ].filter(Boolean)
    res.json({
      githubOAuth: Boolean(process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET),
      smtp: smtpConfigured(),
      ai: aiMode(),
      sandbox: 'bubblewrap',
      limits: LIMITS,
      missingSecrets: missing,
      demoAccounts: ctx.seed
        ? [
            { role: 'Owner', ...DEMO.owner },
            { role: 'Editor', ...DEMO.editor },
            { role: 'Viewer', ...DEMO.viewer },
          ]
        : [],
    })
  })

  app.post('/api/auth/signup', wrap(async (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase()
    const password = String(req.body?.password || '')
    const name = String(req.body?.name || '').trim()
    if (!validEmail(email)) throw new HttpError(400, 'Enter a valid email')
    if (password.length < 8) throw new HttpError(400, 'Password must be at least 8 characters')
    if (!name || name.length > 80) throw new HttpError(400, 'Enter your name')
    if (ctx.db.prepare('SELECT id FROM users WHERE email=?').get(email)) throw new HttpError(409, 'An account with that email already exists')
    const userId = id()
    ctx.db.prepare('INSERT INTO users (id, email, name, password_hash, github_id, verified_at, created_at) VALUES (?,?,?,?,?,?,?)').run(
      userId,
      email,
      name,
      await hashPassword(password, ctx.rounds),
      null,
      null,
      now(),
    )
    const token = issueEmailToken(ctx.db, userId, 'verify', 24 * 60 * 60 * 1000)
    const url = `${baseUrl(req)}/verify?token=${token}`
    const extra = await deliverLink(ctx, email, 'Verify your SyncForge email', url)
    res.status(201).json({ ok: true, needsVerification: true, ...extra })
  }))

  app.post('/api/auth/verify', wrap(async (req, res) => {
    const row = consumeEmailToken(ctx.db, String(req.body?.token || ''), 'verify')
    if (!row) throw new HttpError(400, 'Verification link is invalid or expired')
    ctx.db.prepare('UPDATE users SET verified_at=? WHERE id=?').run(now(), row.user_id)
    res.json({ ok: true })
  }))

  app.post('/api/auth/login', wrap(async (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase()
    const password = String(req.body?.password || '')
    const user = ctx.db.prepare('SELECT * FROM users WHERE email=?').get(email) as any
    if (!user || !(await checkPassword(password, user.password_hash))) throw new HttpError(401, 'Email or password is incorrect')
    if (!user.verified_at) throw new HttpError(403, 'Verify your email before logging in', 'EMAIL_UNVERIFIED')
    sessionCookie(res, req, createSession(ctx.db, user.id))
    res.json({ user: publicUser(user) })
  }))

  app.post('/api/auth/logout', wrap(async (req, res) => {
    destroySession(ctx.db, readCookie(req, SESSION_COOKIE))
    res.clearCookie(SESSION_COOKIE, { path: '/' })
    res.json({ ok: true })
  }))

  app.get('/api/auth/me', wrap(async (req, res) => {
    const user = requireUser(ctx.db, req)
    res.json({ user: publicUser(user) })
  }))

  app.post('/api/auth/forgot', wrap(async (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase()
    const user = validEmail(email) ? (ctx.db.prepare('SELECT * FROM users WHERE email=?').get(email) as any) : null
    let devUrl: string | undefined
    if (user) {
      const token = issueEmailToken(ctx.db, user.id, 'reset', 60 * 60 * 1000)
      const url = `${baseUrl(req)}/reset?token=${token}`
      const extra = await deliverLink(ctx, email, 'Reset your SyncForge password', url)
      devUrl = (extra as any).devUrl
    }
    res.json({ ok: true, message: 'If that account exists, a reset link is ready.', ...(devUrl ? { devUrl } : {}) })
  }))

  app.post('/api/auth/reset', wrap(async (req, res) => {
    const password = String(req.body?.password || '')
    if (password.length < 8) throw new HttpError(400, 'Password must be at least 8 characters')
    const row = consumeEmailToken(ctx.db, String(req.body?.token || ''), 'reset')
    if (!row) throw new HttpError(400, 'Reset link is invalid or expired')
    ctx.db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(await hashPassword(password, ctx.rounds), row.user_id)
    ctx.db.prepare('DELETE FROM sessions WHERE user_id=?').run(row.user_id)
    res.json({ ok: true })
  }))

  app.get('/api/auth/github', (req, res) => {
    if (!process.env.GITHUB_CLIENT_ID || !process.env.GITHUB_CLIENT_SECRET) {
      res.redirect('/login?error=github_unconfigured')
      return
    }
    const state = randomToken(16)
    res.cookie('sf_oauth', state, { httpOnly: true, sameSite: 'lax', secure: Boolean(req.secure), path: '/', maxAge: 600000 })
    const callback = process.env.GITHUB_CALLBACK_URL || `${baseUrl(req)}/api/auth/github/callback`
    const url = new URL('https://github.com/login/oauth/authorize')
    url.searchParams.set('client_id', process.env.GITHUB_CLIENT_ID)
    url.searchParams.set('redirect_uri', callback)
    url.searchParams.set('scope', 'read:user user:email')
    url.searchParams.set('state', state)
    res.redirect(url.toString())
  })

  app.get('/api/auth/github/callback', wrap(async (req, res) => {
    if (!process.env.GITHUB_CLIENT_ID || !process.env.GITHUB_CLIENT_SECRET) {
      res.redirect('/login?error=github_unconfigured')
      return
    }
    const state = String(req.query.state || '')
    if (!state || state !== readCookie(req, 'sf_oauth')) {
      res.redirect('/login?error=github_state')
      return
    }
    res.clearCookie('sf_oauth', { path: '/' })
    const callback = process.env.GITHUB_CALLBACK_URL || `${baseUrl(req)}/api/auth/github/callback`
    const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({
        client_id: process.env.GITHUB_CLIENT_ID,
        client_secret: process.env.GITHUB_CLIENT_SECRET,
        code: String(req.query.code || ''),
        redirect_uri: callback,
        state,
      }),
    })
    const tokenJson = (await tokenRes.json()) as any
    if (!tokenJson.access_token) {
      res.redirect('/login?error=github_token')
      return
    }
    const ghUser = (await fetch('https://api.github.com/user', { headers: { authorization: `Bearer ${tokenJson.access_token}`, 'user-agent': 'syncforge' } }).then((r) => r.json())) as any
    let email = ghUser.email as string | null
    if (!email) {
      const emails = (await fetch('https://api.github.com/user/emails', { headers: { authorization: `Bearer ${tokenJson.access_token}`, 'user-agent': 'syncforge' } }).then((r) => r.json())) as any[]
      email = emails?.find((item) => item.primary && item.verified)?.email || emails?.find((item) => item.verified)?.email || null
    }
    if (!email) {
      res.redirect('/login?error=github_no_email')
      return
    }
    email = email.toLowerCase()
    let user = ctx.db.prepare('SELECT * FROM users WHERE github_id=?').get(String(ghUser.id)) as any
    if (!user) user = ctx.db.prepare('SELECT * FROM users WHERE email=?').get(email) as any
    if (!user) {
      const userId = id()
      ctx.db.prepare('INSERT INTO users (id, email, name, password_hash, github_id, verified_at, created_at) VALUES (?,?,?,?,?,?,?)').run(
        userId,
        email,
        ghUser.name || ghUser.login || email,
        null,
        String(ghUser.id),
        now(),
        now(),
      )
      user = ctx.db.prepare('SELECT * FROM users WHERE id=?').get(userId)
    } else {
      ctx.db.prepare('UPDATE users SET github_id=?, verified_at=COALESCE(verified_at, ?) WHERE id=?').run(String(ghUser.id), now(), user.id)
    }
    sessionCookie(res, req, createSession(ctx.db, user.id))
    res.redirect('/app')
  }))

  app.get('/api/workspaces', wrap(async (req, res) => {
    const user = requireUser(ctx.db, req)
    const rows = ctx.db.prepare(
      `SELECT w.*, m.role FROM workspaces w JOIN memberships m ON m.workspace_id=w.id
       WHERE m.user_id=? ORDER BY w.created_at`,
    ).all(user.id)
    res.json({ workspaces: rows })
  }))

  app.post('/api/workspaces', wrap(async (req, res) => {
    const user = requireUser(ctx.db, req)
    const name = String(req.body?.name || '').trim()
    if (!name || name.length > 80) throw new HttpError(400, 'Workspace name is required')
    const wsId = id()
    ctx.db.prepare('INSERT INTO workspaces (id, name, owner_id, ai_token_budget, ai_tokens_used, run_concurrency, created_at) VALUES (?,?,?,?,?,?,?)').run(
      wsId, name, user.id, 200000, 0, 4, now(),
    )
    ctx.db.prepare('INSERT INTO memberships (user_id, workspace_id, role, project_id, invite_id, expires_at, created_at) VALUES (?,?,?,?,?,?,?)').run(
      user.id, wsId, 'owner', null, null, null, now(),
    )
    audit(ctx.db, wsId, user.id, 'workspace.create', wsId, { name })
    res.status(201).json({ workspace: ctx.db.prepare('SELECT * FROM workspaces WHERE id=?').get(wsId) })
  }))

  app.get('/api/workspaces/:id', wrap(async (req, res) => {
    const user = requireUser(ctx.db, req)
    const member = assertMember(ctx.db, user, req.params.id)
    const workspace = ctx.db.prepare('SELECT * FROM workspaces WHERE id=?').get(req.params.id)
    res.json({ workspace, role: member.role })
  }))

  app.patch('/api/workspaces/:id', wrap(async (req, res) => {
    const user = requireUser(ctx.db, req)
    assertMember(ctx.db, user, req.params.id)
    const { member } = { member: assertMember(ctx.db, user, req.params.id) }
    if (member.role !== 'owner') throw new HttpError(403, 'Only the owner can do that')
    if (req.body?.name) {
      const name = String(req.body.name).trim()
      if (!name || name.length > 80) throw new HttpError(400, 'Invalid name')
      ctx.db.prepare('UPDATE workspaces SET name=? WHERE id=?').run(name, req.params.id)
    }
    if (req.body?.aiTokenBudget != null) {
      const budget = Number(req.body.aiTokenBudget)
      if (!Number.isFinite(budget) || budget < 0) throw new HttpError(400, 'Invalid AI budget')
      ctx.db.prepare('UPDATE workspaces SET ai_token_budget=? WHERE id=?').run(Math.floor(budget), req.params.id)
    }
    if (req.body?.runConcurrency != null) {
      const cap = Number(req.body.runConcurrency)
      if (!Number.isFinite(cap) || cap < 1 || cap > 20) throw new HttpError(400, 'Invalid concurrency cap')
      ctx.db.prepare('UPDATE workspaces SET run_concurrency=? WHERE id=?').run(Math.floor(cap), req.params.id)
    }
    res.json({ workspace: ctx.db.prepare('SELECT * FROM workspaces WHERE id=?').get(req.params.id) })
  }))

  app.get('/api/workspaces/:id/members', wrap(async (req, res) => {
    const user = requireUser(ctx.db, req)
    assertMember(ctx.db, user, req.params.id)
    const members = ctx.db.prepare(
      `SELECT u.id, u.name, u.email, m.role, m.project_id, m.expires_at FROM memberships m
       JOIN users u ON u.id=m.user_id WHERE m.workspace_id=? ORDER BY u.name`,
    ).all(req.params.id)
    res.json({ members })
  }))

  app.patch('/api/workspaces/:id/members/:userId', wrap(async (req, res) => {
    const user = requireUser(ctx.db, req)
    const actor = assertMember(ctx.db, user, req.params.id)
    if (actor.role !== 'owner') throw new HttpError(403, 'Only the owner can change roles')
    const role = String(req.body?.role || '')
    if (role !== 'editor' && role !== 'viewer') throw new HttpError(400, 'Role must be editor or viewer')
    const target = ctx.db.prepare('SELECT * FROM memberships WHERE user_id=? AND workspace_id=?').get(req.params.userId, req.params.id) as any
    if (!target) throw new HttpError(404, 'Member not found')
    if (target.role === 'owner') throw new HttpError(400, 'The owner role cannot be changed here')
    ctx.db.prepare('UPDATE memberships SET role=? WHERE user_id=? AND workspace_id=?').run(role, req.params.userId, req.params.id)
    audit(ctx.db, req.params.id, user.id, 'role.change', req.params.userId, { role })
    res.json({ ok: true })
  }))

  app.post('/api/workspaces/:id/invites', wrap(async (req, res) => {
    const user = requireUser(ctx.db, req)
    const actor = assertMember(ctx.db, user, req.params.id)
    if (actor.role !== 'owner') throw new HttpError(403, 'Only the owner can invite')
    const role = String(req.body?.role || 'editor')
    if (!['editor', 'viewer', 'guest'].includes(role)) throw new HttpError(400, 'Invite role must be editor, viewer, or guest')
    const expiresIn = Number(req.body?.expiresInSec ?? 60 * 60 * 24)
    if (!Number.isFinite(expiresIn) || expiresIn < 30 || expiresIn > 60 * 60 * 24 * 30) throw new HttpError(400, 'Invalid expiry')
    const maxUses = Number(req.body?.maxUses ?? 1)
    if (!Number.isFinite(maxUses) || maxUses < 1 || maxUses > 500) throw new HttpError(400, 'Invalid max uses')
    const projectId = req.body?.projectId ? String(req.body.projectId) : null
    if (role === 'guest' && !projectId) throw new HttpError(400, 'Guest invites must target one project')
    if (projectId) {
      const project = ctx.db.prepare('SELECT id FROM projects WHERE id=? AND workspace_id=?').get(projectId, req.params.id)
      if (!project) throw new HttpError(400, 'Project not in this workspace')
    }
    const inviteId = id()
    const token = randomToken()
    ctx.db.prepare(
      'INSERT INTO invites (id, workspace_id, project_id, role, token_hash, expires_at, max_uses, uses, revoked_at, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,NULL,?,?)',
    ).run(inviteId, req.params.id, projectId, role, (await import('./util.js')).sha256(token), now() + expiresIn * 1000, Math.floor(maxUses), 0, user.id, now())
    audit(ctx.db, req.params.id, user.id, 'invite.create', inviteId, { role, maxUses, projectId })
    res.status(201).json({ invite: { id: inviteId, role, url: `${baseUrl(req)}/invite/${token}`, expiresAt: now() + expiresIn * 1000, maxUses } })
  }))

  app.get('/api/workspaces/:id/invites', wrap(async (req, res) => {
    const user = requireUser(ctx.db, req)
    const actor = assertMember(ctx.db, user, req.params.id)
    if (actor.role !== 'owner') throw new HttpError(403, 'Only the owner can view invites')
    const invites = ctx.db.prepare('SELECT id, role, project_id, expires_at, max_uses, uses, revoked_at, created_at FROM invites WHERE workspace_id=? ORDER BY created_at DESC').all(req.params.id)
    res.json({ invites })
  }))

  app.post('/api/workspaces/:id/invites/:inviteId/revoke', wrap(async (req, res) => {
    const user = requireUser(ctx.db, req)
    const actor = assertMember(ctx.db, user, req.params.id)
    if (actor.role !== 'owner') throw new HttpError(403, 'Only the owner can revoke invites')
    const invite = ctx.db.prepare('SELECT * FROM invites WHERE id=? AND workspace_id=?').get(req.params.inviteId, req.params.id) as any
    if (!invite) throw new HttpError(404, 'Invite not found')
    ctx.db.prepare('UPDATE invites SET revoked_at=? WHERE id=?').run(now(), invite.id)
    ctx.db.prepare('DELETE FROM memberships WHERE invite_id=?').run(invite.id)
    ctx.hub.kickInvite(invite.id, 'invite_revoked')
    audit(ctx.db, req.params.id, user.id, 'invite.revoke', invite.id, {})
    res.json({ ok: true })
  }))

  app.get('/api/invites/:token', wrap(async (req, res) => {
    const invite = await loadInvite(ctx, req.params.token)
    const workspace = ctx.db.prepare('SELECT id, name FROM workspaces WHERE id=?').get(invite.workspace_id) as any
    const project = invite.project_id ? ctx.db.prepare('SELECT id, name FROM projects WHERE id=?').get(invite.project_id) : null
    res.json({ role: invite.role, workspace, project, expiresAt: invite.expires_at, remaining: invite.max_uses - invite.uses })
  }))

  app.post('/api/invites/:token/accept', wrap(async (req, res) => {
    const user = requireUser(ctx.db, req)
    const invite = await loadInvite(ctx, req.params.token)
    consumeInvite(ctx, invite, user.id)
    audit(ctx.db, invite.workspace_id, user.id, 'workspace.join', invite.id, { role: invite.role })
    res.json({ ok: true, workspaceId: invite.workspace_id, projectId: invite.project_id, role: invite.role })
  }))

  app.post('/api/invites/:token/guest', wrap(async (req, res) => {
    const invite = await loadInvite(ctx, req.params.token)
    if (invite.role !== 'guest') throw new HttpError(400, 'This invite needs an account. Log in and accept it.')
    const name = String(req.body?.name || '').trim()
    if (!name || name.length > 80) throw new HttpError(400, 'Enter your name')
    const userId = id()
    const email = `guest+${userId.slice(0, 8)}@guests.syncforge.test`
    ctx.db.prepare('INSERT INTO users (id, email, name, password_hash, github_id, verified_at, created_at) VALUES (?,?,?,?,?,?,?)').run(
      userId, email, name, null, null, now(), now(),
    )
    consumeInvite(ctx, invite, userId)
    sessionCookie(res, req, createSession(ctx.db, userId))
    audit(ctx.db, invite.workspace_id, userId, 'workspace.join', invite.id, { role: 'guest' })
    res.status(201).json({ ok: true, workspaceId: invite.workspace_id, projectId: invite.project_id, role: 'guest' })
  }))

  app.get('/api/workspaces/:id/projects', wrap(async (req, res) => {
    const user = requireUser(ctx.db, req)
    const member = assertMember(ctx.db, user, req.params.id)
    let projects = ctx.db.prepare('SELECT * FROM projects WHERE workspace_id=? ORDER BY created_at').all(req.params.id) as any[]
    if (member.project_id) projects = projects.filter((project) => project.id === member.project_id)
    res.json({ projects })
  }))

  app.post('/api/workspaces/:id/projects', wrap(async (req, res) => {
    const user = requireUser(ctx.db, req)
    const member = assertMember(ctx.db, user, req.params.id)
    if (member.role !== 'owner' && member.role !== 'editor') throw new HttpError(403, 'You cannot create projects')
    const name = String(req.body?.name || '').trim()
    if (!name || name.length > 80) throw new HttpError(400, 'Project name is required')
    const projectId = id()
    ctx.db.prepare('INSERT INTO projects (id, workspace_id, name, parent_project_id, branched_from_seq, created_by, created_at) VALUES (?,?,?,?,?,?,?)').run(
      projectId, req.params.id, name, null, null, user.id, now(),
    )
    const room = ctx.hub.getRoom(projectId)
    createNode(room.doc, { name: 'README.md', parentId: null, type: 'file', content: `# ${name}\n` }, { userId: user.id, server: true })
    audit(ctx.db, req.params.id, user.id, 'project.create', projectId, { name })
    res.status(201).json({ project: ctx.db.prepare('SELECT * FROM projects WHERE id=?').get(projectId) })
  }))

  app.get('/api/projects/:id', wrap(async (req, res) => {
    const user = requireUser(ctx.db, req)
    const { project, member } = projectAccess(ctx.db, user, req.params.id, 'read')
    res.json({ project, role: member.role, color: colorFor(user.id) })
  }))

  app.get('/api/projects/:id/tree', wrap(async (req, res) => {
    const user = requireUser(ctx.db, req)
    const { project } = projectAccess(ctx.db, user, req.params.id, 'read')
    const room = ctx.hub.getRoom(project.id)
    res.json({ files: listFiles(room.doc) })
  }))

  app.post('/api/projects/:id/files', wrap(async (req, res) => {
    const user = requireUser(ctx.db, req)
    const { project } = projectAccess(ctx.db, user, req.params.id, 'edit')
    const name = String(req.body?.name || '')
    if (!validSegment(name)) throw new HttpError(400, 'Invalid file name')
    const type = req.body?.type === 'folder' ? 'folder' : 'file'
    const parentId = req.body?.parentId ? String(req.body.parentId) : null
    const content = String(req.body?.content || '')
    if (content.length > 3_000_000) throw new HttpError(413, 'File exceeds the 2 MB working limit')
    const count = (ctx.db.prepare('SELECT COUNT(*) AS n FROM file_index WHERE project_id=?').get(project.id) as any).n
    if (count >= 500) throw new HttpError(400, 'This project already has 500 files')
    const room = ctx.hub.getRoom(project.id)
    if (parentId && !listFiles(room.doc).some((file) => file.id === parentId && file.type === 'folder')) throw new HttpError(400, 'Parent folder not found')
    const fileId = createNode(room.doc, { name, parentId, type, content }, { userId: user.id, server: true })
    res.status(201).json({ file: listFiles(room.doc).find((file) => file.id === fileId) })
  }))

  app.patch('/api/projects/:id/files/:fileId', wrap(async (req, res) => {
    const user = requireUser(ctx.db, req)
    const { project } = projectAccess(ctx.db, user, req.params.id, 'edit')
    const room = ctx.hub.getRoom(project.id)
    const patch: { name?: string; parentId?: string | null } = {}
    if (req.body?.name != null) {
      if (!validSegment(String(req.body.name))) throw new HttpError(400, 'Invalid file name')
      patch.name = String(req.body.name)
    }
    if (req.body?.parentId !== undefined) patch.parentId = req.body.parentId ? String(req.body.parentId) : null
    updateMeta(room.doc, req.params.fileId, patch, { userId: user.id, server: true })
    res.json({ file: listFiles(room.doc).find((file) => file.id === req.params.fileId) })
  }))

  app.delete('/api/projects/:id/files/:fileId', wrap(async (req, res) => {
    const user = requireUser(ctx.db, req)
    const { project } = projectAccess(ctx.db, user, req.params.id, 'edit')
    const room = ctx.hub.getRoom(project.id)
    deleteNode(room.doc, req.params.fileId, { userId: user.id, server: true })
    res.json({ ok: true })
  }))

  app.put('/api/projects/:id/files/:fileId/content', wrap(async (req, res) => {
    const user = requireUser(ctx.db, req)
    const { project } = projectAccess(ctx.db, user, req.params.id, 'edit')
    const content = String(req.body?.content ?? '')
    if (content.length > 3_000_000) throw new HttpError(413, 'File exceeds the 2 MB working limit')
    const room = ctx.hub.getRoom(project.id)
    setFileContent(room.doc, req.params.fileId, content, { userId: user.id, server: true })
    res.json({ ok: true, length: content.length })
  }))

  app.get('/api/files/:fileId', wrap(async (req, res) => {
    const user = requireUser(ctx.db, req)
    const requested = typeof req.query.projectId === 'string' ? req.query.projectId : undefined
    const file = fileAccess(ctx.db, user, req.params.fileId, requested)
    const room = ctx.hub.getRoom(file.project_id)
    const node = listFiles(room.doc).find((item) => item.id === file.file_id)
    res.json({
      id: file.file_id,
      projectId: file.project_id,
      workspaceId: file.workspace_id,
      name: node?.name || file.name,
      path: node?.path || file.path,
      type: node?.type || file.type,
      content: node?.type === 'file' ? getFileContent(room.doc, file.file_id) : '',
    })
  }))

  app.post('/api/projects/:id/import', wrap(async (req, res) => {
    const user = requireUser(ctx.db, req)
    const { project } = projectAccess(ctx.db, user, req.params.id, 'edit')
    const url = String(req.body?.url || '').trim()
    const match = url.match(/^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/)
    if (!match) throw new HttpError(400, 'Only https://github.com/owner/repo URLs can be imported')
    const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-import-'))
    try {
      await execFileAsync('git', ['clone', '--depth', '1', url, dest], { timeout: 30_000 })
      const room = ctx.hub.getRoom(project.id)
      const origin = { userId: user.id, server: true }
      let imported = 0
      const walk = (dir: string, parentId: string | null) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (entry.name === '.git' || entry.name === 'node_modules' || entry.name.startsWith('.')) continue
          const full = path.join(dir, entry.name)
          if (entry.isSymbolicLink()) continue
          if (entry.isDirectory()) {
            const folderId = createNode(room.doc, { name: entry.name, parentId, type: 'folder' }, origin)
            walk(full, folderId)
            continue
          }
          if (!entry.isFile()) continue
          const stat = fs.statSync(full)
          if (stat.size > 2 * 1024 * 1024) continue
          const buf = fs.readFileSync(full)
          if (buf.subarray(0, 1024).includes(0)) continue
          if ((ctx.db.prepare('SELECT COUNT(*) AS n FROM file_index WHERE project_id=?').get(project.id) as any).n >= 500) return
          createNode(room.doc, { name: entry.name, parentId, type: 'file', content: buf.toString('utf8') }, origin)
          imported++
        }
      }
      walk(dest, null)
      ctx.hub.reindexNow(project.id)
      audit(ctx.db, project.workspace_id, user.id, 'project.import', project.id, { url, imported })
      res.json({ ok: true, imported })
    } finally {
      fs.rmSync(dest, { recursive: true, force: true })
    }
  }))

  app.get('/api/projects/:id/export', wrap(async (req, res) => {
    const user = requireUser(ctx.db, req)
    const { project } = projectAccess(ctx.db, user, req.params.id, 'read')
    const room = ctx.hub.getRoom(project.id)
    const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-export-'))
    try {
      for (const file of listFiles(room.doc)) {
        if (file.type !== 'file') continue
        const target = path.join(dest, file.path)
        fs.mkdirSync(path.dirname(target), { recursive: true })
        fs.writeFileSync(target, getFileContent(room.doc, file.id))
      }
      const zipPath = path.join(os.tmpdir(), `syncforge-${project.id}.zip`)
      await execFileAsync('zip', ['-r', zipPath, '.'], { cwd: dest })
      res.download(zipPath, `${project.name || 'project'}.zip`, () => fs.rm(zipPath, { force: true }, () => {}))
    } finally {
      fs.rmSync(dest, { recursive: true, force: true })
    }
  }))

  app.post('/api/projects/:id/run', wrap(async (req, res) => {
    const user = requireUser(ctx.db, req)
    const { project, workspace } = projectAccess(ctx.db, user, req.params.id, 'run')
    const room = ctx.hub.getRoom(project.id)
    const file = listFiles(room.doc).find((item) => item.id === String(req.body?.fileId || '') && item.type === 'file')
    if (!file) throw new HttpError(400, 'Choose a file to run')
    const language = languageFromName(file.path)
    if (!language) throw new HttpError(400, 'This file cannot be executed')
    assertQuota(ctx, user.id, workspace)
    const files: Record<string, string> = {}
    for (const item of listFiles(room.doc)) if (item.type === 'file') files[item.path] = getFileContent(room.doc, item.id)
    const runId = id()
    ctx.db.prepare(
      'INSERT INTO runs (id, project_id, workspace_id, user_id, language, file_path, status, exit_code, signal, message, cpu_ms, mem_peak_kb, output, started_at, finished_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    ).run(runId, project.id, workspace.id, user.id, language, file.path, 'running', null, null, null, null, null, '', now(), null)
    ctx.db.prepare('INSERT INTO run_events (user_id, workspace_id, at) VALUES (?,?,?)').run(user.id, workspace.id, now())
    ctx.metrics.runs++
    audit(ctx.db, workspace.id, user.id, 'run.start', runId, { language, file: file.path })
    const sandbox = startSandbox({
      files,
      language,
      entry: file.path,
      stdin: typeof req.body?.stdin === 'string' ? req.body.stdin : undefined,
      interactive: Boolean(req.body?.interactive),
      events: {
        onStdout: (chunk) => ctx.hub.broadcastJSON(project.id, { type: 'run-output', runId, stream: 'stdout', data: chunk }),
        onStderr: (chunk) => ctx.hub.broadcastJSON(project.id, { type: 'run-output', runId, stream: 'stderr', data: chunk }),
        onExit: (result) => {
          try {
            ctx.db.prepare(
              'UPDATE runs SET status=?, exit_code=?, signal=?, message=?, cpu_ms=?, mem_peak_kb=?, output=?, finished_at=? WHERE id=?',
            ).run(result.status, result.exitCode, result.signal, result.message, result.cpuMs, result.memPeakKb, result.output.slice(0, 500_000), now(), runId)
            ctx.hub.broadcastJSON(project.id, { type: 'run-status', runId, status: result.status, exitCode: result.exitCode, message: result.message, durationMs: result.durationMs })
            ctx.runs.delete(runId)
            audit(ctx.db, workspace.id, user.id, 'run.finish', runId, { status: result.status, message: result.message })
          } catch (err) {
            log('error', 'run finish failed', { runId, error: String(err) })
          }
        },
      },
    })
    ctx.runs.set(runId, { projectId: project.id, userId: user.id, sandbox })
    res.status(202).json({ runId, status: 'running', language })
  }))

  app.get('/api/runs/:id', wrap(async (req, res) => {
    const user = requireUser(ctx.db, req)
    const run = ctx.db.prepare('SELECT * FROM runs WHERE id=?').get(req.params.id) as any
    if (!run) throw new HttpError(404, 'Run not found')
    projectAccess(ctx.db, user, run.project_id, 'read')
    const durationMs = run.finished_at && run.started_at ? Number(run.finished_at) - Number(run.started_at) : null
    res.json({ run: { ...run, durationMs } })
  }))

  app.post('/api/runs/:id/stop', wrap(async (req, res) => {
    const user = requireUser(ctx.db, req)
    const run = ctx.db.prepare('SELECT * FROM runs WHERE id=?').get(req.params.id) as any
    if (!run) throw new HttpError(404, 'Run not found')
    projectAccess(ctx.db, user, run.project_id, 'run')
    ctx.runs.get(run.id)?.sandbox.kill('stopped')
    res.json({ ok: true })
  }))

  app.post('/api/runs/:id/stdin', wrap(async (req, res) => {
    const user = requireUser(ctx.db, req)
    const run = ctx.db.prepare('SELECT * FROM runs WHERE id=?').get(req.params.id) as any
    if (!run) throw new HttpError(404, 'Run not found')
    projectAccess(ctx.db, user, run.project_id, 'run')
    const handle = ctx.runs.get(run.id)
    if (!handle) throw new HttpError(409, 'Run is not active')
    handle.sandbox.writeStdin(String(req.body?.data ?? ''))
    res.json({ ok: true })
  }))

  app.post('/api/projects/:id/terminal', wrap(async (req, res) => {
    const user = requireUser(ctx.db, req)
    const { project } = projectAccess(ctx.db, user, req.params.id, 'run')
    const existing = ctx.terminals.get(project.id)
    if (existing) {
      res.json({ ok: true, shared: true })
      return
    }
    const room = ctx.hub.getRoom(project.id)
    const files: Record<string, string> = { '.keep': '' }
    for (const item of listFiles(room.doc)) if (item.type === 'file') files[item.path] = getFileContent(room.doc, item.id)
    const sandbox = startSandbox({
      files,
      language: 'shell',
      entry: '.',
      interactive: true,
      wallMs: 10 * 60 * 1000,
      events: {
        onStdout: (chunk) => ctx.hub.broadcastJSON(project.id, { type: 'terminal-output', stream: 'stdout', data: chunk }),
        onStderr: (chunk) => ctx.hub.broadcastJSON(project.id, { type: 'terminal-output', stream: 'stderr', data: chunk }),
        onExit: () => ctx.terminals.delete(project.id),
      },
    })
    ctx.terminals.set(project.id, { projectId: project.id, userId: user.id, sandbox })
    res.status(201).json({ ok: true })
  }))

  app.post('/api/projects/:id/terminal/input', wrap(async (req, res) => {
    const user = requireUser(ctx.db, req)
    projectAccess(ctx.db, user, req.params.id, 'run')
    const terminal = ctx.terminals.get(req.params.id)
    if (!terminal) throw new HttpError(409, 'Start the shared terminal first')
    terminal.sandbox.writeStdin(String(req.body?.data ?? ''))
    res.json({ ok: true })
  }))

  app.post('/api/projects/:id/ai/chat', wrap(async (req, res) => {
    const user = requireUser(ctx.db, req)
    const { project, workspace } = projectAccess(ctx.db, user, req.params.id, 'read')
    const message = String(req.body?.message || '').trim()
    if (!message) throw new HttpError(400, 'Message is required')
    if (message.length > 8000) throw new HttpError(400, 'Message is too long')
    if (workspace.ai_tokens_used >= workspace.ai_token_budget) throw new HttpError(402, 'AI token budget exhausted')
    const room = ctx.hub.getRoom(project.id)
    let hits = retrieve(ctx.db, project.id, message, 4)
    if (hits.length === 0) {
      ctx.hub.reindexNow(project.id)
      hits = retrieve(ctx.db, project.id, message, 4)
    }
    const open = listFiles(room.doc).find((file) => file.id === String(req.body?.openFileId || ''))
    const local = localAnswer(message, hits, open?.path)
    res.setHeader('Content-Type', 'text/event-stream')
    res.setHeader('Cache-Control', 'no-cache')
    res.setHeader('Connection', 'keep-alive')
    res.flushHeaders?.()
    const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    for (const hit of hits) send('citation', { fileId: hit.fileId, path: hit.path, start: hit.start, end: hit.end, score: Math.round(hit.score * 1000) / 1000 })
    let full = ''
    const delay = Number(process.env.AI_STREAM_DELAY_MS ?? 6)
    try {
      if (aiMode() === 'openai') {
        try {
          for await (const token of streamOpenAI(message, hits, open?.path)) {
            full += token
            send('token', { t: token })
          }
        } catch (err) {
          log('error', 'openai stream failed', { error: String(err) })
          full = `The configured model was unavailable (${String(err).slice(0, 160)}). Local project retrieval answered instead.\n\n${local.text}`
          for await (const token of streamText(full, delay)) send('token', { t: token })
        }
      } else {
        full = local.text
        for await (const token of streamText(full, delay)) send('token', { t: token })
      }
    } catch (err) {
      send('error', { error: String(err) })
    }
    if (local.suggestion) {
      const preview = suggestionPatch(room.doc, local.suggestion)
      send('suggestion', { ...local.suggestion, patch: preview.patch })
    }
    const tokens = estimateTokens(message + full)
    ctx.db.prepare('UPDATE workspaces SET ai_tokens_used = ai_tokens_used + ? WHERE id=?').run(tokens, workspace.id)
    send('done', { tokens, mode: aiMode() })
    res.end()
  }))

  app.post('/api/projects/:id/ai/complete', wrap(async (req, res) => {
    const user = requireUser(ctx.db, req)
    const { project } = projectAccess(ctx.db, user, req.params.id, 'read')
    const room = ctx.hub.getRoom(project.id)
    const fileId = String(req.body?.fileId || '')
    const result = completeFromProject(room.doc, fileId, String(req.body?.before || ''))
    res.json(result)
  }))

  app.post('/api/projects/:id/ai/explain', wrap(async (req, res) => {
    const user = requireUser(ctx.db, req)
    const { project, workspace } = projectAccess(ctx.db, user, req.params.id, 'read')
    if (workspace.ai_tokens_used >= workspace.ai_token_budget) throw new HttpError(402, 'AI token budget exhausted')
    const run = req.body?.runId ? (ctx.db.prepare('SELECT * FROM runs WHERE id=? AND project_id=?').get(String(req.body.runId), project.id) as any) : null
    const errorText = String(req.body?.error || run?.output || run?.message || '')
    const room = ctx.hub.getRoom(project.id)
    const file = listFiles(room.doc).find((item) => item.path === run?.file_path) || listFiles(room.doc).find((item) => item.type === 'file')
    const code = file ? getFileContent(room.doc, file.id) : ''
    const hits = retrieve(ctx.db, project.id, `${errorText}\n${code.slice(0, 500)}`, 3)
    const explanation = [
      `The run failed${run ? ` (${run.language}, ${run.message || 'error'})` : ''}.`,
      '',
      'Error output:',
      '```',
      errorText.slice(0, 2000) || '(no output)',
      '```',
      '',
      file ? `I read \`${file.path}\` and the rest of the project index.` : 'I read the project index.',
      hits[0] ? `Most relevant code is \`${hits[0].path}\` lines ${hits[0].start}-${hits[0].end}.` : '',
      '',
      diagnose(errorText, code),
    ].filter(Boolean).join('\n')
    res.setHeader('Content-Type', 'text/event-stream')
    res.setHeader('Cache-Control', 'no-cache')
    res.flushHeaders?.()
    for (const hit of hits) res.write(`event: citation\ndata: ${JSON.stringify({ fileId: hit.fileId, path: hit.path, start: hit.start, end: hit.end })}\n\n`)
    for await (const token of streamText(explanation, Number(process.env.AI_STREAM_DELAY_MS ?? 4))) {
      res.write(`event: token\ndata: ${JSON.stringify({ t: token })}\n\n`)
    }
    const tokens = estimateTokens(explanation)
    ctx.db.prepare('UPDATE workspaces SET ai_tokens_used = ai_tokens_used + ? WHERE id=?').run(tokens, workspace.id)
    res.write(`event: done\ndata: ${JSON.stringify({ tokens })}\n\n`)
    res.end()
  }))

  app.post('/api/projects/:id/ai/preview', wrap(async (req, res) => {
    const user = requireUser(ctx.db, req)
    const { project } = projectAccess(ctx.db, user, req.params.id, 'read')
    const room = ctx.hub.getRoom(project.id)
    const suggestion = readSuggestion(req.body)
    const before = getFileContent(room.doc, suggestion.fileId)
    const after = previewLineEdit(before, suggestion.startLine, suggestion.endLine, suggestion.replacement)
    const patch = createPatch(suggestion.path || suggestion.fileId, before, after, '', '')
    res.json({ patch, before, after })
  }))

  app.post('/api/projects/:id/ai/apply', wrap(async (req, res) => {
    const user = requireUser(ctx.db, req)
    const { project } = projectAccess(ctx.db, user, req.params.id, 'edit')
    const room = ctx.hub.getRoom(project.id)
    const suggestion = readSuggestion(req.body)
    const applied = applySuggestion(room.doc, suggestion, { userId: user.id, server: true })
    res.json({ ok: true, after: applied.after })
  }))

  app.get('/api/projects/:id/history/summary', wrap(async (req, res) => {
    const user = requireUser(ctx.db, req)
    const { project } = projectAccess(ctx.db, user, req.params.id, 'read')
    const bounds = ctx.db.prepare('SELECT MIN(seq) AS minSeq, MAX(seq) AS maxSeq, COUNT(*) AS count FROM doc_updates WHERE project_id=?').get(project.id) as any
    const authors = ctx.db.prepare(
      `SELECT DISTINCT u.id, u.name FROM doc_updates d LEFT JOIN users u ON u.id=d.author_id WHERE d.project_id=?`,
    ).all(project.id)
    res.json({
      minSeq: bounds.minSeq || 0,
      maxSeq: bounds.maxSeq || 0,
      count: bounds.count || 0,
      authors: (authors as any[]).map((author) => ({ id: author.id, name: author.name || 'System', color: colorFor(author.id || 'system') })),
    })
  }))

  app.get('/api/projects/:id/history', wrap(async (req, res) => {
    const user = requireUser(ctx.db, req)
    const { project } = projectAccess(ctx.db, user, req.params.id, 'read')
    const seq = Number(req.query.seq ?? maxSeq(ctx.db, project.id))
    const frame = historyFrame(ctx.db, project.id, seq)
    if (!frame) throw new HttpError(404, 'No history at that point')
    res.json(frame)
  }))

  app.post('/api/projects/:id/checkpoints', wrap(async (req, res) => {
    const user = requireUser(ctx.db, req)
    const { project } = projectAccess(ctx.db, user, req.params.id, 'edit')
    const name = String(req.body?.name || '').trim()
    if (!name || name.length > 80) throw new HttpError(400, 'Checkpoint name is required')
    const seq = maxSeq(ctx.db, project.id)
    const checkpointId = id()
    ctx.db.prepare('INSERT INTO checkpoints (id, project_id, name, seq, created_by, created_at) VALUES (?,?,?,?,?,?)').run(checkpointId, project.id, name, seq, user.id, now())
    res.status(201).json({ checkpoint: ctx.db.prepare('SELECT * FROM checkpoints WHERE id=?').get(checkpointId) })
  }))

  app.get('/api/projects/:id/checkpoints', wrap(async (req, res) => {
    const user = requireUser(ctx.db, req)
    const { project } = projectAccess(ctx.db, user, req.params.id, 'read')
    res.json({ checkpoints: ctx.db.prepare('SELECT * FROM checkpoints WHERE project_id=? ORDER BY created_at').all(project.id) })
  }))

  app.post('/api/projects/:id/restore', wrap(async (req, res) => {
    const user = requireUser(ctx.db, req)
    const { project } = projectAccess(ctx.db, user, req.params.id, 'edit')
    let seq = req.body?.seq != null ? Number(req.body.seq) : null
    if (req.body?.checkpointId) {
      const checkpoint = ctx.db.prepare('SELECT * FROM checkpoints WHERE id=? AND project_id=?').get(String(req.body.checkpointId), project.id) as any
      if (!checkpoint) throw new HttpError(404, 'Checkpoint not found')
      seq = Number(checkpoint.seq)
    }
    if (seq == null || !Number.isFinite(seq)) throw new HttpError(400, 'Choose a seq or checkpoint')
    const before = (ctx.db.prepare('SELECT COUNT(*) AS n FROM doc_updates WHERE project_id=?').get(project.id) as any).n
    const target = historyFrame(ctx.db, project.id, seq)
    if (!target) throw new HttpError(404, 'Nothing to restore')
    const room = ctx.hub.getRoom(project.id)
    const targetDocFiles = new Map(target.files.map((file) => [file.id, file]))
    room.doc.transact(() => {
      const live = room.doc.getMap('files')
      const ids: string[] = []
      live.forEach((_meta, fileId) => ids.push(fileId))
      for (const fileId of ids) {
        if (!targetDocFiles.has(fileId)) {
          live.delete(fileId)
          const text = room.doc.getText('c:' + fileId)
          if (text.length) text.delete(0, text.length)
        }
      }
      for (const file of target.files) {
        live.set(file.id, { name: file.name, parentId: file.parentId, type: file.type })
        if (file.type === 'file') {
          const text = room.doc.getText('c:' + file.id)
          if (text.toString() !== file.content) {
            if (text.length) text.delete(0, text.length)
            if (file.content) text.insert(0, file.content)
          }
        }
      }
    }, { userId: user.id, server: true })
    const after = (ctx.db.prepare('SELECT COUNT(*) AS n FROM doc_updates WHERE project_id=?').get(project.id) as any).n
    audit(ctx.db, project.workspace_id, user.id, 'history.restore', project.id, { seq, before, after })
    res.json({ ok: true, restoredSeq: seq, updatesBefore: before, updatesAfter: after })
  }))

  app.post('/api/projects/:id/branch', wrap(async (req, res) => {
    const user = requireUser(ctx.db, req)
    const { project } = projectAccess(ctx.db, user, req.params.id, 'edit')
    const name = String(req.body?.name || '').trim()
    if (!name) throw new HttpError(400, 'Branch name is required')
    const seq = req.body?.seq != null ? Number(req.body.seq) : maxSeq(ctx.db, project.id)
    const branchId = id()
    ctx.db.exec('BEGIN IMMEDIATE')
    try {
      ctx.db.prepare('INSERT INTO projects (id, workspace_id, name, parent_project_id, branched_from_seq, created_by, created_at) VALUES (?,?,?,?,?,?,?)').run(
        branchId, project.workspace_id, name, project.id, seq, user.id, now(),
      )
      const rows = ctx.db.prepare('SELECT hash, payload, author_id, created_at FROM doc_updates WHERE project_id=? AND seq<=? ORDER BY seq').all(project.id, seq) as any[]
      const insert = ctx.db.prepare('INSERT INTO doc_updates (project_id, hash, payload, author_id, created_at) VALUES (?,?,?,?,?)')
      for (const row of rows) insert.run(branchId, row.hash, row.payload, row.author_id, row.created_at)
      ctx.db.exec('COMMIT')
    } catch (err) {
      try { ctx.db.exec('ROLLBACK') } catch { /* ignore */ }
      throw err
    }
    audit(ctx.db, project.workspace_id, user.id, 'project.branch', branchId, { from: project.id, seq })
    res.status(201).json({ project: ctx.db.prepare('SELECT * FROM projects WHERE id=?').get(branchId) })
  }))

  app.get('/api/projects/:id/merge-preview', wrap(async (req, res) => {
    const user = requireUser(ctx.db, req)
    const { project } = projectAccess(ctx.db, user, req.params.id, 'read')
    const preview = mergePreview(ctx.db, project.id, String(req.query.branchId || ''))
    if (!preview) throw new HttpError(400, 'Branch was not created from this project')
    res.json(preview)
  }))

  app.post('/api/projects/:id/merge', wrap(async (req, res) => {
    const user = requireUser(ctx.db, req)
    const { project } = projectAccess(ctx.db, user, req.params.id, 'edit')
    const preview = mergePreview(ctx.db, project.id, String(req.body?.branchId || ''))
    if (!preview) throw new HttpError(400, 'Branch was not created from this project')
    const room = ctx.hub.getRoom(project.id)
    const byPath = new Map(listFiles(room.doc).map((file) => [file.path, file]))
    room.doc.transact(() => {
      for (const file of preview.files) {
        const current = byPath.get(file.path)
        if (!current) {
          createNode(room.doc, { name: path.basename(file.path), parentId: null, type: 'file', content: file.merged })
          continue
        }
        if (current.type === 'file') setFileContent(room.doc, current.id, file.merged)
      }
    }, { userId: user.id, server: true })
    res.json({ ok: true, conflicts: preview.files.filter((file) => file.conflict).map((file) => file.path) })
  }))

  app.get('/api/projects/:id/comments', wrap(async (req, res) => {
    const user = requireUser(ctx.db, req)
    const { project } = projectAccess(ctx.db, user, req.params.id, 'read')
    res.json({ threads: commentViews(ctx, project.id) })
  }))

  app.post('/api/projects/:id/comments', wrap(async (req, res) => {
    const user = requireUser(ctx.db, req)
    const { project } = projectAccess(ctx.db, user, req.params.id, 'comment')
    const fileId = String(req.body?.fileId || '')
    const index = Number(req.body?.index || 0)
    const body = String(req.body?.body || '').trim()
    if (!body) throw new HttpError(400, 'Comment is empty')
    const room = ctx.hub.getRoom(project.id)
    if (!listFiles(room.doc).some((file) => file.id === fileId)) throw new HttpError(404, 'File not found')
    const rel = Y.createRelativePositionFromTypeIndex(room.doc.getText('c:' + fileId), Math.max(0, index))
    const threadId = id()
    ctx.db.prepare('INSERT INTO comment_threads (id, project_id, file_id, anchor_json, resolved, created_by, created_at) VALUES (?,?,?,?,0,?,?)').run(
      threadId, project.id, fileId, JSON.stringify(Y.relativePositionToJSON(rel)), user.id, now(),
    )
    addMessage(ctx, threadId, user, body, project)
    res.status(201).json({ thread: commentViews(ctx, project.id).find((thread) => thread.id === threadId) })
  }))

  app.post('/api/comments/:id/messages', wrap(async (req, res) => {
    const user = requireUser(ctx.db, req)
    const thread = ctx.db.prepare('SELECT * FROM comment_threads WHERE id=?').get(req.params.id) as any
    if (!thread) throw new HttpError(404, 'Comment not found')
    const { project } = projectAccess(ctx.db, user, thread.project_id, 'comment')
    const body = String(req.body?.body || '').trim()
    if (!body) throw new HttpError(400, 'Comment is empty')
    addMessage(ctx, thread.id, user, body, project)
    res.status(201).json({ ok: true })
  }))

  app.post('/api/comments/:id/resolve', wrap(async (req, res) => {
    const user = requireUser(ctx.db, req)
    const thread = ctx.db.prepare('SELECT * FROM comment_threads WHERE id=?').get(req.params.id) as any
    if (!thread) throw new HttpError(404, 'Comment not found')
    projectAccess(ctx.db, user, thread.project_id, 'comment')
    ctx.db.prepare('UPDATE comment_threads SET resolved=1 WHERE id=?').run(thread.id)
    res.json({ ok: true })
  }))

  app.post('/api/comments/:id/reopen', wrap(async (req, res) => {
    const user = requireUser(ctx.db, req)
    const thread = ctx.db.prepare('SELECT * FROM comment_threads WHERE id=?').get(req.params.id) as any
    if (!thread) throw new HttpError(404, 'Comment not found')
    projectAccess(ctx.db, user, thread.project_id, 'comment')
    ctx.db.prepare('UPDATE comment_threads SET resolved=0 WHERE id=?').run(thread.id)
    res.json({ ok: true })
  }))

  app.get('/api/notifications', wrap(async (req, res) => {
    const user = requireUser(ctx.db, req)
    const notifications = ctx.db.prepare('SELECT * FROM notifications WHERE user_id=? ORDER BY created_at DESC LIMIT 50').all(user.id)
    res.json({ notifications })
  }))

  app.post('/api/notifications/:id/read', wrap(async (req, res) => {
    const user = requireUser(ctx.db, req)
    ctx.db.prepare('UPDATE notifications SET read_at=? WHERE id=? AND user_id=?').run(now(), req.params.id, user.id)
    res.json({ ok: true })
  }))

  app.get('/api/workspaces/:id/audit', wrap(async (req, res) => {
    const user = requireUser(ctx.db, req)
    const member = assertMember(ctx.db, user, req.params.id)
    if (member.role !== 'owner') throw new HttpError(403, 'Only the owner can view the audit log')
    const events = ctx.db.prepare('SELECT * FROM audit_events WHERE workspace_id=? ORDER BY created_at DESC LIMIT 200').all(req.params.id)
    res.json({ events })
  }))

  app.get('/api/workspaces/:id/dashboard', wrap(async (req, res) => {
    const user = requireUser(ctx.db, req)
    const member = assertMember(ctx.db, user, req.params.id)
    if (member.role !== 'owner') throw new HttpError(403, 'Only the owner can view the dashboard')
    const workspace = ctx.db.prepare('SELECT * FROM workspaces WHERE id=?').get(req.params.id) as any
    const start = new Date()
    start.setUTCHours(0, 0, 0, 0)
    const runsToday = (ctx.db.prepare('SELECT COUNT(*) AS n FROM runs WHERE workspace_id=? AND started_at>=?').get(req.params.id, start.getTime()) as any).n
    const storage = (ctx.db.prepare(
      `SELECT COALESCE(SUM(LENGTH(payload)), 0) AS bytes FROM doc_updates WHERE project_id IN (SELECT id FROM projects WHERE workspace_id=?)`,
    ).get(req.params.id) as any).bytes
    res.json({
      activeUsers: ctx.hub.connectionCount(req.params.id),
      runsToday,
      aiTokensUsed: workspace.ai_tokens_used,
      aiTokenBudget: workspace.ai_token_budget,
      storageBytes: storage,
      connections: ctx.hub.connectionCount(),
      runsTotal: ctx.metrics.runs,
      errors: recentErrors().slice(-20),
    })
  }))

  app.post('/internal/sync', wrap(async (req, res) => {
    if (req.get('x-sync-secret') !== ctx.hub.secret) throw new HttpError(403, 'Forbidden')
    const update = Buffer.from(String(req.body?.update || ''), 'base64')
    if (!req.body?.projectId || update.length === 0) throw new HttpError(400, 'Bad sync payload')
    ctx.hub.applyPeer(String(req.body.projectId), update)
    res.json({ ok: true })
  }))
}

function assertQuota(ctx: Ctx, userId: string, workspace: any) {
  const since = now() - 60_000
  const rate = (ctx.db.prepare('SELECT COUNT(*) AS n FROM run_events WHERE user_id=? AND at>?').get(userId, since) as any).n
  if (rate >= 20) throw new HttpError(429, 'Rate limit: 20 runs per minute')
  const inflight = (ctx.db.prepare(`SELECT COUNT(*) AS n FROM runs WHERE workspace_id=? AND status='running'`).get(workspace.id) as any).n
  if (inflight >= (workspace.run_concurrency || 4)) throw new HttpError(429, 'Workspace run concurrency limit reached')
}

async function loadInvite(ctx: Ctx, token: string) {
  const { sha256 } = await import('./util.js')
  const invite = ctx.db.prepare('SELECT * FROM invites WHERE token_hash=?').get(sha256(token)) as any
  if (!invite) throw new HttpError(404, 'Invite not found')
  if (invite.revoked_at) throw new HttpError(410, 'Invite has been revoked')
  if (invite.expires_at < now()) throw new HttpError(410, 'Invite has expired')
  if (invite.uses >= invite.max_uses) throw new HttpError(410, 'Invite has no uses left')
  return invite
}

function consumeInvite(ctx: Ctx, invite: any, userId: string) {
  const updated = ctx.db.prepare(
    'UPDATE invites SET uses = uses + 1 WHERE id=? AND revoked_at IS NULL AND uses < max_uses AND expires_at > ?',
  ).run(invite.id, now())
  if (!updated.changes) throw new HttpError(410, 'Invite is no longer valid')
  const existing = ctx.db.prepare('SELECT * FROM memberships WHERE user_id=? AND workspace_id=?').get(userId, invite.workspace_id) as any
  if (existing) return
  ctx.db.prepare('INSERT INTO memberships (user_id, workspace_id, role, project_id, invite_id, expires_at, created_at) VALUES (?,?,?,?,?,?,?)').run(
    userId,
    invite.workspace_id,
    invite.role,
    invite.role === 'guest' ? invite.project_id : null,
    invite.id,
    invite.role === 'guest' ? invite.expires_at : null,
    now(),
  )
}

function readSuggestion(body: any) {
  const fileId = String(body?.fileId || '')
  const startLine = Number(body?.startLine)
  const endLine = Number(body?.endLine)
  const replacement = String(body?.replacement ?? '')
  if (!fileId || !Number.isFinite(startLine) || !Number.isFinite(endLine)) throw new HttpError(400, 'Suggestion is incomplete')
  return { fileId, path: String(body?.path || ''), startLine, endLine, replacement }
}

function diagnose(errorText: string, code: string) {
  if (/SyntaxError|unexpected/i.test(errorText)) return 'This looks like a syntax error. Check the line number in the traceback against the file above.'
  if (/NameError|ReferenceError|is not defined/i.test(errorText)) return 'A name is used before it is defined. The citation points at the closest matching code in the project.'
  if (/MemoryError|OutOfMemory|memory limit/i.test(errorText)) return 'The sandbox killed the process because it passed the 256 MB memory limit.'
  if (/CPU time limit/i.test(errorText)) return 'The sandbox killed the process because it used more than 10 seconds of CPU.'
  if (/ModuleNotFoundError|Cannot find module/i.test(errorText)) return 'An import could not be resolved inside the sandbox. Only the project files and the language standard library are available, and there is no network.'
  if (code.includes('TODO')) return 'There is a TODO in the file that may be unfinished.'
  return 'Compare the traceback with the cited lines. The sandbox has no network and a read-only operating system, so missing files or sockets fail closed.'
}

function addMessage(ctx: Ctx, threadId: string, user: any, body: string, project: any) {
  ctx.db.prepare('INSERT INTO comment_messages (id, thread_id, user_id, body, created_at) VALUES (?,?,?,?,?)').run(id(), threadId, user.id, body, now())
  const members = ctx.db.prepare(
    `SELECT u.id, u.name, u.email FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.workspace_id=?`,
  ).all(project.workspace_id) as any[]
  const seen = new Set<string>()
  for (const match of body.matchAll(/@([A-Za-z0-9_.-]+)/g)) {
    const token = match[1].toLowerCase()
    for (const member of members) {
      if (seen.has(member.id) || member.id === user.id) continue
      const name = String(member.name || '').toLowerCase()
      const local = String(member.email || '').split('@')[0].toLowerCase()
      if (name !== token && local !== token) continue
      seen.add(member.id)
      const noteId = id()
      const text = `${user.name} mentioned you: ${body.slice(0, 180)}`
      ctx.db.prepare('INSERT INTO notifications (id, user_id, workspace_id, project_id, body, read_at, created_at) VALUES (?,?,?,?,?,?,?)').run(
        noteId, member.id, project.workspace_id, project.id, text, null, now(),
      )
      ctx.hub.sendToUser(member.id, { type: 'notification', notification: { id: noteId, body: text, projectId: project.id, createdAt: now() } })
    }
  }
  ctx.hub.broadcastJSON(project.id, { type: 'comment', threadId })
}

function commentViews(ctx: Ctx, projectId: string) {
  const room = ctx.hub.getRoom(projectId)
  const threads = ctx.db.prepare('SELECT * FROM comment_threads WHERE project_id=? ORDER BY created_at').all(projectId) as any[]
  return threads.map((thread) => {
    let index: number | null = null
    let line: number | null = null
    try {
      const rel = Y.createRelativePositionFromJSON(JSON.parse(thread.anchor_json))
      const abs = Y.createAbsolutePositionFromRelativePosition(rel, room.doc)
      if (abs) {
        index = abs.index
        const content = getFileContent(room.doc, thread.file_id)
        line = content.slice(0, abs.index).split('\n').length
      }
    } catch {
      index = null
    }
    const messages = ctx.db.prepare(
      `SELECT cm.*, u.name FROM comment_messages cm JOIN users u ON u.id=cm.user_id WHERE cm.thread_id=? ORDER BY cm.created_at`,
    ).all(thread.id)
    return { ...thread, resolved: Boolean(thread.resolved), index, line, messages }
  })
}

void textsByPath
void canEdit
void log
