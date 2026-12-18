import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import type { FileNode } from '../shared/files.js'
import { listFiles } from '../shared/files.js'
import { api, ApiError, streamSSE } from './api.js'
import { CollabEditor, editorCursor } from './editor.js'
import { RequireAuth, ThemeToggle, useAuth } from './shell.js'
import { connectRoom, type Room } from './sync.js'

type Msg = { id: number; role: 'user' | 'assistant'; text: string; citations: any[]; suggestion: any }

function useDark() {
  const [dark, setDark] = useState(() => document.documentElement.dataset.theme !== 'light')
  useEffect(() => {
    const obs = new MutationObserver(() => setDark(document.documentElement.dataset.theme === 'dark'))
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    return () => obs.disconnect()
  }, [])
  return dark
}

function Tree({
  files, parent, depth, openId, onOpen,
}: { files: FileNode[]; parent: string | null; depth: number; openId: string; onOpen: (file: FileNode) => void }) {
  const kids = files.filter((file) => (file.parentId || null) === parent)
    .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'folder' ? -1 : 1))
  if (!kids.length) return null
  return (
    <ul className="list">
      {kids.map((file) => (
        <li key={file.id} style={{ display: 'block', paddingLeft: depth * 12 }}>
          <button className="file-btn" type="button" aria-current={file.id === openId} onClick={() => onOpen(file)}>
            <span className="small muted">{file.type === 'folder' ? 'Folder' : 'File'}</span> {file.name}
          </button>
          {file.type === 'folder' ? <Tree files={files} parent={file.id} depth={depth + 1} openId={openId} onOpen={onOpen} /> : null}
        </li>
      ))}
    </ul>
  )
}

export function Ide() {
  const { projectId = '' } = useParams()
  const { user } = useAuth()
  const navigate = useNavigate()
  const dark = useDark()
  const [meta, setMeta] = useState<any>(null)
  const [room, setRoom] = useState<Room | null>(null)
  const [status, setStatus] = useState('connecting')
  const [files, setFiles] = useState<FileNode[]>([])
  const [openId, setOpenId] = useState('')
  const [pane, setPane] = useState<'files' | 'edit' | 'assist' | 'out'>('edit')
  const [assist, setAssist] = useState<'ai' | 'people' | 'comments'>('ai')
  const [outTab, setOutTab] = useState<'console' | 'terminal' | 'history'>('console')
  const [people, setPeople] = useState<any[]>([])
  const [follow, setFollow] = useState<number | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [fileName, setFileName] = useState('')
  const [rename, setRename] = useState('')
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [messages, setMessages] = useState<Msg[]>([])
  const [prompt, setPrompt] = useState('What does the greet function do?')
  const [busy, setBusy] = useState(false)
  const [comments, setComments] = useState<any[]>([])
  const [commentBody, setCommentBody] = useState('')
  const [run, setRun] = useState<any>(null)
  const [stdin, setStdin] = useState('')
  const [term, setTerm] = useState('')
  const [termIn, setTermIn] = useState('')
  const [summary, setSummary] = useState<any>(null)
  const [scrub, setScrub] = useState<number | null>(null)
  const [frame, setFrame] = useState<any>(null)
  const [checkpoint, setCheckpoint] = useState('Before class')
  const [checkpoints, setCheckpoints] = useState<any[]>([])
  const [projects, setProjects] = useState<any[]>([])
  const [branchName, setBranchName] = useState('experiment')
  const [mergeId, setMergeId] = useState('')
  const [preview, setPreview] = useState<any>(null)
  const [notes, setNotes] = useState<any[]>([])
  const [importUrl, setImportUrl] = useState('https://github.com/octocat/Hello-World')
  const [kicked, setKicked] = useState('')

  useEffect(() => {
    let dead = false
    let current: Room | null = null
    api(`/api/projects/${projectId}`).then((res) => {
      if (dead) return
      setMeta(res)
      const editable = res.role === 'owner' || res.role === 'editor' || res.role === 'guest'
      current = connectRoom(projectId, setStatus, editable)
      setRoom(current)
    }).catch((err) => {
      if (!dead) setError(err instanceof ApiError ? err.message : 'Could not open the project')
    })
    return () => {
      dead = true
      current?.close()
    }
  }, [projectId])

  useEffect(() => {
    if (!room || !user || !meta?.color) return
    room.awareness.setLocalStateField('user', { name: user.name, color: meta.color, colorLight: `${meta.color}55` })
  }, [room, user, meta])

  useEffect(() => {
    if (!room) return
    const syncFiles = () => setFiles(listFiles(room.doc))
    room.doc.getMap('files').observeDeep(syncFiles)
    syncFiles()
    const syncPeople = () => {
      const rows: any[] = []
      room.awareness.getStates().forEach((state: any, clientId: number) => {
        if (state?.user) rows.push({ clientId, ...state.user, file: state.file || '' })
      })
      setPeople(rows)
      if (follow != null) {
        const target = rows.find((row) => row.clientId === follow)
        if (target?.file) setOpenId(target.file)
      }
    }
    room.awareness.on('change', syncPeople)
    syncPeople()
    const unsub = room.subscribe((msg) => {
      if (msg.type === 'kicked') {
        setKicked(msg.reason === 'invite_revoked' ? 'This invite was revoked.' : 'Your access ended.')
        return
      }
      if (msg.type === 'error') setError(msg.message || 'The server rejected that edit')
      if (msg.type === 'notification') setNotes((prev) => [msg.notification, ...prev])
      if (msg.type === 'comment') {
        api(`/api/projects/${projectId}/comments`).then((res) => setComments(res.threads)).catch(() => {})
      }
      if (msg.type === 'run-output') {
        setRun((prev: any) => prev && prev.id === msg.runId ? { ...prev, output: (prev.output || '') + msg.data } : prev)
      }
      if (msg.type === 'run-status') {
        setRun((prev: any) => prev && prev.id === msg.runId ? { ...prev, ...msg } : prev)
      }
      if (msg.type === 'terminal-output') setTerm((prev) => (prev + msg.data).slice(-20000))
    })
    return () => {
      room.doc.getMap('files').unobserveDeep(syncFiles)
      room.awareness.off('change', syncPeople)
      unsub()
    }
  }, [room, projectId, follow])

  useEffect(() => {
    if (!files.length) return
    if (openId && files.some((file) => file.id === openId)) return
    const preferred = files.find((file) => file.path === 'src/main.py') || files.find((file) => file.type === 'file')
    if (preferred) setOpenId(preferred.id)
  }, [files, openId])

  const open = files.find((file) => file.id === openId) || null
  const role = meta?.role || 'viewer'
  const canEdit = role === 'owner' || role === 'editor' || role === 'guest'
  const canRun = canEdit
  const live = scrub == null || (summary && scrub === summary.maxSeq)

  const refreshHistory = useCallback(async () => {
    const [sum, marks] = await Promise.all([
      api(`/api/projects/${projectId}/history/summary`),
      api(`/api/projects/${projectId}/checkpoints`),
    ])
    setSummary(sum)
    setCheckpoints(marks.checkpoints)
  }, [projectId])

  useEffect(() => {
    if (outTab !== 'history') return
    refreshHistory().catch((err) => setError(err.message))
    if (meta?.project?.workspace_id) {
      api(`/api/workspaces/${meta.project.workspace_id}/projects`).then((res) => setProjects(res.projects)).catch(() => {})
    }
  }, [outTab, refreshHistory, meta])

  useEffect(() => {
    if (scrub == null) return
    api(`/api/projects/${projectId}/history?seq=${scrub}`).then(setFrame).catch(() => {})
  }, [scrub, projectId])

  useEffect(() => {
    api(`/api/projects/${projectId}/comments`).then((res) => setComments(res.threads)).catch(() => {})
    api('/api/notifications').then((res) => setNotes(res.notifications)).catch(() => {})
  }, [projectId])

  const runFile = useCallback(async () => {
    if (!open || open.type !== 'file') return
    setError('')
    setOutTab('console')
    setPane('out')
    try {
      const res = await api<any>(`/api/projects/${projectId}/run`, { body: { fileId: open.id } })
      setRun({ id: res.runId, status: 'running', output: '', language: res.language })
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Run failed to start')
    }
  }, [open, projectId])

  const branches = projects.filter((project) => project.parent_project_id === projectId)
  const unread = notes.filter((note) => !note.read_at).length
  const replayFile = frame?.files?.find((file: any) => file.id === openId) || frame?.files?.find((file: any) => file.type === 'file')
  const fileComments = comments.filter((thread) => thread.file_id === openId)

  const statusText = useMemo(() => {
    if (kicked) return kicked
    if (status === 'online') return 'Live. Edits sync to everyone in this project.'
    if (status === 'offline') return 'Offline. Your edits stay on this device and merge when you reconnect.'
    return 'Connecting…'
  }, [status, kicked])

  return (
    <RequireAuth>
      <div className={`ide pane-${pane}`}>
        <a className="skip" href="#editor">Skip to editor</a>
        <header className="topbar">
          <Link className="brand" to="/">Sync<span>Forge</span></Link>
          <div>
            <strong>{meta?.project?.name || 'Project'}</strong>
            <div className="small muted">{statusText}</div>
          </div>
          <span className="badge">{role}</span>
          {meta?.project?.workspace_id ? <Link to={`/app/w/${meta.project.workspace_id}`}>Workspace</Link> : null}
          <div className="grow" />
          <button className="btn-quiet" type="button" onClick={async () => {
            setAssist('comments')
            setPane('assist')
            for (const note of notes.filter((item) => !item.read_at)) {
              await api(`/api/notifications/${note.id}/read`, { method: 'POST', body: {} }).catch(() => {})
            }
            setNotes((prev) => prev.map((note) => ({ ...note, read_at: note.read_at || Date.now() })))
          }}>Notifications {unread}</button>
          <ThemeToggle />
          <button className="btn-quiet" type="button" onClick={() => { void api('/api/auth/logout', { method: 'POST', body: {} }).then(() => navigate('/')) }}>Log out</button>
        </header>
        <div className="mobile-nav" role="tablist" aria-label="Workspace panes">
          {(['files', 'edit', 'assist', 'out'] as const).map((item) => (
            <button key={item} className="btn-quiet" type="button" role="tab" aria-selected={pane === item} onClick={() => setPane(item)}>
              {item === 'files' ? 'Files' : item === 'edit' ? 'Editor' : item === 'assist' ? 'Assist' : 'Output'}
            </button>
          ))}
        </div>
        <nav className="files" aria-label="Files">
          <h2 className="small">Files</h2>
          <Tree files={files} parent={null} depth={0} openId={openId} onOpen={(file) => { setOpenId(file.id); setPane('edit'); setScrub(null); setConfirmDelete(false) }} />
          {canEdit ? (
            <form className="stack" onSubmit={async (event) => {
              event.preventDefault()
              setError('')
              try {
                const res = await api<any>(`/api/projects/${projectId}/files`, { body: { name: fileName, type: 'file', parentId: open?.type === 'folder' ? open.id : open?.parentId || null } })
                setFileName('')
                setOpenId(res.file.id)
              } catch (err) {
                setError(err instanceof ApiError ? err.message : 'Could not create the file')
              }
            }}>
              <label className="field"><span>New file name</span><input value={fileName} onChange={(e) => setFileName(e.target.value)} placeholder="notes.py" /></label>
              <button className="btn" type="submit">Create file</button>
            </form>
          ) : <p className="small">Viewers can follow along and comment. They cannot change files.</p>}
          {canEdit && open ? (
            <form className="stack" onSubmit={async (event) => {
              event.preventDefault()
              await api(`/api/projects/${projectId}/files/${open.id}`, { method: 'PATCH', body: { name: rename || open.name } })
            }}>
              <label className="field"><span>Rename {open.name}</span><input value={rename} onChange={(e) => setRename(e.target.value)} /></label>
              <button className="btn-quiet" type="submit">Rename</button>
              {confirmDelete ? (
                <button className="btn-danger" type="button" onClick={async () => {
                  await api(`/api/projects/${projectId}/files/${open.id}`, { method: 'DELETE' })
                  setOpenId('')
                  setConfirmDelete(false)
                }}>Confirm delete</button>
              ) : <button className="btn-danger" type="button" onClick={() => setConfirmDelete(true)}>Delete</button>}
            </form>
          ) : null}
          <form className="stack" onSubmit={async (event) => {
            event.preventDefault()
            setNotice('')
            try {
              const res = await api<any>(`/api/projects/${projectId}/import`, { body: { url: importUrl } })
              setNotice(`Imported ${res.imported} files.`)
            } catch (err) {
              setError(err instanceof ApiError ? err.message : 'Import failed')
            }
          }}>
            <label className="field"><span>Import a public GitHub repo</span><input value={importUrl} onChange={(e) => setImportUrl(e.target.value)} /></label>
            <button className="btn-quiet" type="submit" disabled={!canEdit}>Import</button>
            <a href={`/api/projects/${projectId}/export`}>Export zip</a>
          </form>
        </nav>
        <section className="stage" aria-label="Editor">
          {error ? <p className="banner error" role="alert">{error}</p> : null}
          {notice ? <p className="banner" role="status">{notice}</p> : null}
          {kicked ? <p className="banner" role="alert">{kicked}</p> : null}
          {!canEdit ? <p className="banner">You are a viewer. The document is read-only.</p> : null}
          <div id="editor">
            {open && room && live && open.type === 'file' ? (
              <CollabEditor
                doc={room.doc}
                awareness={room.awareness}
                projectId={projectId}
                fileId={open.id}
                filePath={open.path}
                canEdit={canEdit && !kicked}
                dark={dark}
                onRun={() => { if (canRun) void runFile() }}
              />
            ) : null}
            {!live ? (
              <div>
                <p className="banner">
                  {frame
                    ? <>Keystroke {frame.seq} by <span className="swatch" style={{ background: frame.authorColor }} /> {frame.authorName}</>
                    : 'Loading this edit…'}
                </p>
                {replayFile ? <pre className="replay" style={{ borderColor: frame?.authorColor || 'var(--brass)' }}>{replayFile.content}</pre> : <p className="banner">This edit updated the file tree.</p>}
              </div>
            ) : null}
            {open?.type === 'folder' ? <p className="banner">Folder {open.name}. Choose a file inside it.</p> : null}
          </div>
          <div className="row" style={{ padding: 8 }}>
            <button className="btn" type="button" disabled={!canRun || !open || open.type !== 'file'} onClick={() => void runFile()}>Run</button>
            <span className="small muted">Ctrl or Command Enter also runs the open file.</span>
          </div>
        </section>
        <aside className="assist" aria-label="Collaboration">
          <div className="tabs" role="tablist">
            <button type="button" role="tab" aria-selected={assist === 'ai'} onClick={() => setAssist('ai')}>Assistant</button>
            <button type="button" role="tab" aria-selected={assist === 'people'} onClick={() => setAssist('people')}>People</button>
            <button type="button" role="tab" aria-selected={assist === 'comments'} onClick={() => setAssist('comments')}>Comments</button>
          </div>
          {assist === 'ai' ? (
            <div className="stack">
              <p className="small">Ask about the whole project. Answers cite files, including ones you do not have open.</p>
              <div aria-live="polite" className="small">{busy ? 'Assistant is writing…' : messages.length ? 'Reply ready.' : ''}</div>
              {messages.map((message) => (
                <article key={message.id} className="notice">
                  <strong>{message.role === 'user' ? 'You' : 'Assistant'}</strong>
                  <pre className="log" style={{ maxHeight: 220 }}>{message.text}</pre>
                  {message.citations?.length ? (
                    <ul className="list">
                      {message.citations.map((hit, index) => (
                        <li key={index}>
                          <button className="file-btn" type="button" onClick={() => { if (hit.fileId) { setOpenId(hit.fileId); setPane('edit') } }}>
                            {hit.path} lines {hit.start}–{hit.end}
                          </button>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  {message.suggestion ? (
                    <div className="stack">
                      <pre className="log">{message.suggestion.patch}</pre>
                      <button className="btn" type="button" disabled={!canEdit} onClick={async () => {
                        await api(`/api/projects/${projectId}/ai/apply`, { body: message.suggestion })
                        setNotice('Applied the suggestion. Everyone sees the edit.')
                      }}>Apply suggestion</button>
                    </div>
                  ) : null}
                </article>
              ))}
              <form className="stack" onSubmit={async (event) => {
                event.preventDefault()
                const text = prompt.trim()
                if (!text) return
                const id = Date.now()
                setMessages((prev) => [...prev, { id, role: 'user', text, citations: [], suggestion: null }, { id: id + 1, role: 'assistant', text: '', citations: [], suggestion: null }])
                setPrompt('')
                setBusy(true)
                try {
                  await streamSSE(`/api/projects/${projectId}/ai/chat`, { message: text, openFileId: openId }, (eventName, data) => {
                    setMessages((prev) => prev.map((message) => {
                      if (message.id !== id + 1) return message
                      if (eventName === 'token') return { ...message, text: message.text + (data.t || '') }
                      if (eventName === 'citation') return { ...message, citations: [...message.citations, data] }
                      if (eventName === 'suggestion') return { ...message, suggestion: data }
                      return message
                    }))
                  })
                } catch (err) {
                  setError(err instanceof ApiError ? err.message : 'Assistant failed')
                } finally {
                  setBusy(false)
                }
              }}>
                <label className="field"><span>Message</span><textarea value={prompt} onChange={(e) => setPrompt(e.target.value)} /></label>
                <button className="btn" type="submit" disabled={busy}>Send</button>
              </form>
            </div>
          ) : null}
          {assist === 'people' ? (
            <ul className="list">
              {people.map((person) => (
                <li key={person.clientId} className="person">
                  <span><span className="swatch" style={{ background: person.color }} /> {person.name}</span>
                  <button className="btn-quiet" type="button" aria-pressed={follow === person.clientId} onClick={() => {
                    setFollow(follow === person.clientId ? null : person.clientId)
                    if (person.file) setOpenId(person.file)
                  }}>{follow === person.clientId ? 'Following' : 'Follow'}</button>
                </li>
              ))}
              {people.length === 0 ? <li>Only you are here right now.</li> : null}
            </ul>
          ) : null}
          {assist === 'comments' ? (
            <div className="stack">
              <ul className="list">
                {notes.slice(0, 6).map((note) => <li key={note.id}><span className="small">{note.body}</span></li>)}
              </ul>
              <ul className="list">
                {fileComments.map((thread) => (
                  <li key={thread.id} style={{ display: 'block' }}>
                    <strong>Line {thread.line || '?'}</strong> {thread.resolved ? 'resolved' : 'open'}
                    {(thread.messages || []).map((message: any) => <p key={message.id} className="small">{message.name}: {message.body}</p>)}
                    <div className="row">
                      <button className="btn-quiet" type="button" onClick={async () => {
                        await api(`/api/comments/${thread.id}/${thread.resolved ? 'reopen' : 'resolve'}`, { method: 'POST', body: {} })
                        const res = await api(`/api/projects/${projectId}/comments`)
                        setComments(res.threads)
                      }}>{thread.resolved ? 'Reopen' : 'Resolve'}</button>
                    </div>
                  </li>
                ))}
              </ul>
              <form className="stack" onSubmit={async (event) => {
                event.preventDefault()
                if (!open) return
                await api(`/api/projects/${projectId}/comments`, { body: { fileId: open.id, index: editorCursor(), body: commentBody } })
                setCommentBody('')
                const res = await api(`/api/projects/${projectId}/comments`)
                setComments(res.threads)
              }}>
                <label className="field"><span>Comment on the cursor. Mention someone with @Name</span><textarea value={commentBody} onChange={(e) => setCommentBody(e.target.value)} /></label>
                <button className="btn" type="submit">Add comment</button>
              </form>
            </div>
          ) : null}
        </aside>
        <section className="output" aria-label="Output">
          <div className="tabs" role="tablist">
            <button type="button" role="tab" aria-selected={outTab === 'console'} onClick={() => setOutTab('console')}>Console</button>
            <button type="button" role="tab" aria-selected={outTab === 'terminal'} onClick={() => setOutTab('terminal')}>Terminal</button>
            <button type="button" role="tab" aria-selected={outTab === 'history'} onClick={() => setOutTab('history')}>History</button>
          </div>
          {outTab === 'console' ? (
            <div>
              <p className="small" role="status">{run ? `${run.language || ''} ${run.status || ''} ${run.message || ''}` : 'No run yet.'}</p>
              <pre className="log">{run?.output || ''}</pre>
              {run?.status === 'running' ? (
                <form className="row" onSubmit={async (event) => {
                  event.preventDefault()
                  await api(`/api/runs/${run.id}/stdin`, { body: { data: stdin.endsWith('\n') ? stdin : `${stdin}\n` } })
                  setStdin('')
                }}>
                  <label className="field" style={{ flex: 1 }}><span>Standard input</span><input value={stdin} onChange={(e) => setStdin(e.target.value)} /></label>
                  <button className="btn" type="submit">Send</button>
                  <button className="btn-danger" type="button" onClick={() => api(`/api/runs/${run.id}/stop`, { method: 'POST', body: {} })}>Stop</button>
                </form>
              ) : null}
              {run && run.status && run.status !== 'running' ? (
                <button className="btn-quiet" type="button" onClick={async () => {
                  setAssist('ai')
                  setPane('assist')
                  const id = Date.now()
                  setMessages((prev) => [...prev, { id, role: 'assistant', text: '', citations: [], suggestion: null }])
                  await streamSSE(`/api/projects/${projectId}/ai/explain`, { runId: run.id }, (eventName, data) => {
                    if (eventName === 'token') setMessages((prev) => prev.map((message) => message.id === id ? { ...message, text: message.text + data.t } : message))
                  })
                }}>Explain this result</button>
              ) : null}
            </div>
          ) : null}
          {outTab === 'terminal' ? (
            <div>
              <button className="btn" type="button" disabled={!canRun} onClick={async () => {
                setError('')
                try { await api(`/api/projects/${projectId}/terminal`, { body: {} }) } catch (err) { setError(err instanceof ApiError ? err.message : 'Terminal failed') }
              }}>Start shared terminal</button>
              <pre className="log">{term}</pre>
              <form className="row" onSubmit={async (event) => {
                event.preventDefault()
                await api(`/api/projects/${projectId}/terminal/input`, { body: { data: termIn.endsWith('\n') ? termIn : `${termIn}\n` } })
                setTermIn('')
              }}>
                <label className="field" style={{ flex: 1 }}><span>Terminal input</span><input value={termIn} onChange={(e) => setTermIn(e.target.value)} /></label>
                <button className="btn" type="submit" disabled={!canRun}>Send</button>
              </form>
            </div>
          ) : null}
          {outTab === 'history' ? (
            <div className="stack">
              <p className="small">Drag to replay every saved edit. Restore writes a new change, so the old timeline stays.</p>
              <div className="row">
                {(summary?.authors || []).map((author: any) => (
                  <span key={author.id || author.name}><span className="swatch" style={{ background: author.color }} /> {author.name}</span>
                ))}
              </div>
              {summary ? (
                <div className="row">
                  <label className="field" style={{ flex: 1 }}><span>Timeline {scrub ?? summary.maxSeq} of {summary.minSeq}–{summary.maxSeq} ({summary.count} edits)</span>
                    <input type="range" min={summary.minSeq || 0} max={summary.maxSeq || 0} value={scrub ?? summary.maxSeq} onChange={(event) => setScrub(Number(event.target.value))} />
                  </label>
                  <label className="field"><span>Jump to edit</span>
                    <input type="number" min={summary.minSeq || 0} max={summary.maxSeq || 0} value={scrub ?? summary.maxSeq} onChange={(event) => setScrub(Number(event.target.value))} />
                  </label>
                </div>
              ) : null}
              <div className="row">
                <button className="btn-quiet" type="button" onClick={() => setScrub(null)}>Back to live</button>
                <button className="btn" type="button" disabled={!canEdit || scrub == null} onClick={async () => {
                  await api(`/api/projects/${projectId}/restore`, { body: { seq: scrub } })
                  setScrub(null)
                  setNotice('Restored. The previous edits are still in the timeline.')
                  await refreshHistory()
                }}>Restore this point</button>
              </div>
              <form className="row" onSubmit={async (event) => {
                event.preventDefault()
                await api(`/api/projects/${projectId}/checkpoints`, { body: { name: checkpoint } })
                await refreshHistory()
              }}>
                <label className="field"><span>Checkpoint name</span><input value={checkpoint} onChange={(e) => setCheckpoint(e.target.value)} /></label>
                <button className="btn" type="submit" disabled={!canEdit}>Save checkpoint</button>
              </form>
              <ul className="list">
                {checkpoints.map((mark) => (
                  <li key={mark.id}>
                    <span>{mark.name} at edit {mark.seq}</span>
                    <button className="btn-quiet" type="button" disabled={!canEdit} onClick={async () => {
                      await api(`/api/projects/${projectId}/restore`, { body: { checkpointId: mark.id } })
                      setScrub(null)
                      setNotice(`Restored “${mark.name}”.`)
                      await refreshHistory()
                    }}>Restore</button>
                  </li>
                ))}
              </ul>
              <form className="row" onSubmit={async (event) => {
                event.preventDefault()
                const res = await api<any>(`/api/projects/${projectId}/branch`, { body: { name: branchName, seq: scrub ?? summary?.maxSeq } })
                setNotice(`Branch “${res.project.name}” is ready.`)
                navigate(`/p/${res.project.id}`)
              }}>
                <label className="field"><span>Branch from this point</span><input value={branchName} onChange={(e) => setBranchName(e.target.value)} /></label>
                <button className="btn" type="submit" disabled={!canEdit}>Branch</button>
              </form>
              {branches.length ? (
                <form className="stack" onSubmit={async (event) => {
                  event.preventDefault()
                  const res = await api(`/api/projects/${projectId}/merge-preview?branchId=${encodeURIComponent(mergeId)}`)
                  setPreview(res)
                }}>
                  <label className="field"><span>Merge a branch</span>
                    <select value={mergeId} onChange={(e) => setMergeId(e.target.value)} required>
                      <option value="">Choose a branch</option>
                      {branches.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
                    </select>
                  </label>
                  <button className="btn-quiet" type="submit">Preview merge</button>
                </form>
              ) : <p className="small">Branches you create show up here for a three-way merge.</p>}
              {preview ? (
                <div className="stack">
                  {preview.files.filter((file: any) => file.ours !== file.merged || file.theirs !== file.base).slice(0, 8).map((file: any) => (
                    <article key={file.path}>
                      <strong>{file.path}</strong> {file.conflict ? <span className="badge">conflict</span> : <span className="badge">clean</span>}
                      <pre className="log">{file.merged}</pre>
                    </article>
                  ))}
                  <button className="btn" type="button" disabled={!canEdit} onClick={async () => {
                    await api(`/api/projects/${projectId}/merge`, { body: { branchId: mergeId } })
                    setNotice('Merged into this project.')
                    setPreview(null)
                  }}>Merge into this project</button>
                </div>
              ) : null}
            </div>
          ) : null}
        </section>
      </div>
    </RequireAuth>
  )
}
