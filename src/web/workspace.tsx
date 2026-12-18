import { useEffect, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { api, ApiError } from './api.js'
import { RequireAuth, Shell } from './shell.js'

export function Workspaces() {
  const [rows, setRows] = useState<any[]>([])
  const [name, setName] = useState('')
  const [error, setError] = useState('')
  const load = () => api('/api/workspaces').then((res) => setRows(res.workspaces)).catch((err) => setError(err.message))
  useEffect(() => { void load() }, [])
  return (
    <RequireAuth>
      <Shell>
        <div className="page stack">
          <h1>Workspaces</h1>
          <p className="error" role="alert">{error}</p>
          <ul className="list">
            {rows.map((workspace) => (
              <li key={workspace.id}>
                <Link to={`/app/w/${workspace.id}`}><strong>{workspace.name}</strong></Link>
                <span className="badge">{workspace.role}</span>
              </li>
            ))}
          </ul>
          {rows.length === 0 ? <p>No workspaces yet. Create one to start a project.</p> : null}
          <form className="card row" onSubmit={async (event) => {
            event.preventDefault()
            setError('')
            try {
              await api('/api/workspaces', { body: { name } })
              setName('')
              await load()
            } catch (err) {
              setError(err instanceof ApiError ? err.message : 'Could not create workspace')
            }
          }}>
            <label className="field" style={{ flex: 1 }}><span>New workspace</span><input value={name} onChange={(e) => setName(e.target.value)} required /></label>
            <button className="btn" type="submit">Create</button>
          </form>
        </div>
      </Shell>
    </RequireAuth>
  )
}

export function Workspace() {
  const { workspaceId = '' } = useParams()
  const [info, setInfo] = useState<any>(null)
  const [projects, setProjects] = useState<any[]>([])
  const [members, setMembers] = useState<any[]>([])
  const [invites, setInvites] = useState<any[]>([])
  const [name, setName] = useState('')
  const [invite, setInvite] = useState({ role: 'editor', expiresInSec: 86400, maxUses: 5, projectId: '' })
  const [created, setCreated] = useState('')
  const [error, setError] = useState('')
  const load = async () => {
    const [ws, list, people] = await Promise.all([
      api(`/api/workspaces/${workspaceId}`),
      api(`/api/workspaces/${workspaceId}/projects`),
      api(`/api/workspaces/${workspaceId}/members`),
    ])
    setInfo(ws)
    setProjects(list.projects)
    setMembers(people.members)
    if (ws.role === 'owner') {
      const found = await api(`/api/workspaces/${workspaceId}/invites`)
      setInvites(found.invites)
    }
  }
  useEffect(() => { load().catch((err) => setError(err.message)) }, [workspaceId])
  const owner = info?.role === 'owner'
  return (
    <RequireAuth>
      <Shell>
        <div className="page stack">
          <p className="muted"><Link to="/app">Workspaces</Link></p>
          <h1>{info?.workspace?.name || 'Workspace'} <span className="badge">{info?.role}</span></h1>
          <p className="error" role="alert">{error}</p>
          <div className="grid-2">
            <section className="card stack">
              <h2>Projects</h2>
              <ul className="list">
                {projects.map((project) => (
                  <li key={project.id}>
                    <Link to={`/p/${project.id}`}>{project.name}</Link>
                    {project.parent_project_id ? <span className="badge">branch</span> : <span className="small muted">project</span>}
                  </li>
                ))}
              </ul>
              {info?.role === 'owner' || info?.role === 'editor' ? (
                <form className="row" onSubmit={async (event) => {
                  event.preventDefault()
                  await api(`/api/workspaces/${workspaceId}/projects`, { body: { name } })
                  setName('')
                  await load()
                }}>
                  <label className="field" style={{ flex: 1 }}><span>New project</span><input value={name} onChange={(e) => setName(e.target.value)} required /></label>
                  <button className="btn" type="submit">Create</button>
                </form>
              ) : null}
            </section>
            <section className="card stack">
              <h2>People</h2>
              <ul className="list">
                {members.map((member) => (
                  <li key={member.id}>
                    <span>{member.name}<br /><span className="small muted">{member.email}</span></span>
                    {owner && member.role !== 'owner' ? (
                      <label className="field"><span className="small">Role for {member.name}</span>
                        <select value={member.role} onChange={async (event) => {
                          await api(`/api/workspaces/${workspaceId}/members/${member.id}`, { method: 'PATCH', body: { role: event.target.value } })
                          await load()
                        }}>
                          <option value="editor">Editor</option>
                          <option value="viewer">Viewer</option>
                          {member.role === 'guest' ? <option value="guest">Guest</option> : null}
                        </select>
                      </label>
                    ) : <span className="badge">{member.role}</span>}
                  </li>
                ))}
              </ul>
            </section>
          </div>
          {owner ? (
            <section className="card stack">
              <h2>Invite links</h2>
              <form className="grid-2" onSubmit={async (event) => {
                event.preventDefault()
                setError('')
                try {
                  const res = await api<any>(`/api/workspaces/${workspaceId}/invites`, {
                    body: {
                      role: invite.role,
                      expiresInSec: Number(invite.expiresInSec),
                      maxUses: Number(invite.maxUses),
                      projectId: invite.role === 'guest' ? invite.projectId : undefined,
                    },
                  })
                  setCreated(res.invite.url)
                  await load()
                } catch (err) {
                  setError(err instanceof ApiError ? err.message : 'Could not create invite')
                }
              }}>
                <label className="field"><span>Role</span>
                  <select value={invite.role} onChange={(e) => setInvite({ ...invite, role: e.target.value })}>
                    <option value="editor">Editor</option>
                    <option value="viewer">Viewer</option>
                    <option value="guest">Guest</option>
                  </select>
                </label>
                <label className="field"><span>Expires in seconds</span><input type="number" min={30} value={invite.expiresInSec} onChange={(e) => setInvite({ ...invite, expiresInSec: Number(e.target.value) })} /></label>
                <label className="field"><span>Max uses</span><input type="number" min={1} value={invite.maxUses} onChange={(e) => setInvite({ ...invite, maxUses: Number(e.target.value) })} /></label>
                {invite.role === 'guest' ? (
                  <label className="field"><span>Guest project</span>
                    <select value={invite.projectId} onChange={(e) => setInvite({ ...invite, projectId: e.target.value })} required>
                      <option value="">Choose a project</option>
                      {projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
                    </select>
                  </label>
                ) : null}
                <button className="btn" type="submit">Create invite</button>
              </form>
              {created ? <p className="notice">Share this link: <a href={created}>{created}</a></p> : null}
              <ul className="list">
                {invites.map((item) => (
                  <li key={item.id}>
                    <span>{item.role} · {item.uses}/{item.max_uses} uses {item.revoked_at ? '· revoked' : ''}</span>
                    {!item.revoked_at ? <button className="btn-danger" type="button" onClick={async () => { await api(`/api/workspaces/${workspaceId}/invites/${item.id}/revoke`, { method: 'POST', body: {} }); await load() }}>Revoke</button> : null}
                  </li>
                ))}
              </ul>
              <p><Link to={`/app/w/${workspaceId}/dashboard`}>Owner dashboard and audit log</Link></p>
            </section>
          ) : null}
        </div>
      </Shell>
    </RequireAuth>
  )
}

export function Dashboard() {
  const { workspaceId = '' } = useParams()
  const [dash, setDash] = useState<any>(null)
  const [events, setEvents] = useState<any[]>([])
  const [error, setError] = useState('')
  const [budget, setBudget] = useState('')
  useEffect(() => {
    Promise.all([
      api(`/api/workspaces/${workspaceId}/dashboard`),
      api(`/api/workspaces/${workspaceId}/audit`),
    ]).then(([board, audit]) => {
      setDash(board)
      setEvents(audit.events)
      setBudget(String(board.aiTokenBudget))
    }).catch((err) => setError(err.message))
  }, [workspaceId])
  return (
    <RequireAuth>
      <Shell>
        <div className="page stack">
          <p className="muted"><Link to={`/app/w/${workspaceId}`}>Workspace</Link></p>
          <h1>Owner dashboard</h1>
          <p className="error" role="alert">{error}</p>
          {dash ? (
            <div className="grid-3">
              <article className="card"><h2>Active connections</h2><p className="stat">{dash.activeUsers}</p></article>
              <article className="card"><h2>Runs today</h2><p className="stat">{dash.runsToday}</p></article>
              <article className="card"><h2>Stored history</h2><p className="stat">{Math.round(dash.storageBytes / 1024)} KB</p></article>
              <article className="card"><h2>AI tokens</h2><p className="stat">{dash.aiTokensUsed}<span className="small"> / {dash.aiTokenBudget}</span></p></article>
            </div>
          ) : null}
          <form className="row" onSubmit={async (event) => {
            event.preventDefault()
            const next = await api<any>(`/api/workspaces/${workspaceId}`, { method: 'PATCH', body: { aiTokenBudget: Number(budget) } })
            setDash((prev: any) => ({ ...prev, aiTokenBudget: next.workspace.ai_token_budget }))
          }}>
            <label className="field"><span>AI token budget</span><input value={budget} onChange={(e) => setBudget(e.target.value)} /></label>
            <button className="btn" type="submit">Save budget</button>
          </form>
          <section>
            <h2>Audit log</h2>
            <ul className="list">
              {events.map((event) => (
                <li key={event.id}>
                  <span><strong>{event.action}</strong> <span className="small muted">{new Date(event.created_at).toLocaleString()}</span></span>
                  <span className="small">{event.target || ''}</span>
                </li>
              ))}
            </ul>
          </section>
        </div>
      </Shell>
    </RequireAuth>
  )
}
