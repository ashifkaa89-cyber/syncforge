import type { Request } from 'express'
import type { AppDb } from './db.js'
import { userFromToken, SESSION_COOKIE } from './auth.js'
import { canAdmin, canComment, canEdit, canRun, HttpError } from './util.js'

export function readCookie(req: Request, name: string) {
  const direct = req.cookies?.[name]
  if (direct) return direct as string
  const header = req.headers.cookie || ''
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=')
    if (key === name) return decodeURIComponent(rest.join('='))
  }
  return ''
}

export function currentUser(db: AppDb, req: Request) {
  return userFromToken(db, readCookie(req, SESSION_COOKIE))
}

export function requireUser(db: AppDb, req: Request) {
  const user = currentUser(db, req)
  if (!user) throw new HttpError(401, 'Log in required')
  if (!user.verified_at) throw new HttpError(403, 'Verify your email before continuing', 'EMAIL_UNVERIFIED')
  return user
}

export function loadMembership(db: AppDb, userId: string, workspaceId: string) {
  return (db.prepare('SELECT * FROM memberships WHERE user_id=? AND workspace_id=?').get(userId, workspaceId) as any) || null
}

export function assertMember(db: AppDb, user: any, workspaceId: string) {
  const member = loadMembership(db, user.id, workspaceId)
  if (!member) throw new HttpError(403, 'Forbidden')
  if (member.expires_at && member.expires_at < Date.now()) throw new HttpError(403, 'Access expired')
  return member
}

export function projectAccess(db: AppDb, user: any, projectId: string, need: 'read' | 'edit' | 'run' | 'comment' | 'admin' = 'read') {
  const project = db.prepare('SELECT * FROM projects WHERE id=?').get(projectId) as any
  if (!project) throw new HttpError(404, 'Project not found')
  const member = assertMember(db, user, project.workspace_id)
  if (member.project_id && member.project_id !== project.id) throw new HttpError(403, 'Forbidden')
  if (need === 'edit' && !canEdit(member.role)) throw new HttpError(403, 'Viewers cannot edit')
  if (need === 'run' && !canRun(member.role)) throw new HttpError(403, 'Viewers cannot run code')
  if (need === 'comment' && !canComment(member.role)) throw new HttpError(403, 'You cannot comment')
  if (need === 'admin' && !canAdmin(member.role)) throw new HttpError(403, 'Only the owner can do that')
  const workspace = db.prepare('SELECT * FROM workspaces WHERE id=?').get(project.workspace_id) as any
  return { project, member, workspace }
}

export function fileAccess(db: AppDb, user: any, fileId: string, projectId?: string) {
  const rows = (projectId
    ? db.prepare('SELECT * FROM file_index WHERE file_id=? AND project_id=?').all(fileId, projectId)
    : db.prepare('SELECT * FROM file_index WHERE file_id=?').all(fileId)) as any[]
  if (!rows.length) throw new HttpError(404, 'File not found')
  const accessible = rows.filter((file) => {
    const member = loadMembership(db, user.id, file.workspace_id)
    if (!member) return false
    if (member.expires_at && member.expires_at < Date.now()) return false
    if (member.project_id && member.project_id !== file.project_id) return false
    return true
  })
  if (!accessible.length) throw new HttpError(403, 'Forbidden')
  if (accessible.length > 1) throw new HttpError(400, 'projectId is required')
  return accessible[0]
}
