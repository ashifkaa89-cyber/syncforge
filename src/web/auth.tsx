import { useEffect, useState } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { api, ApiError } from './api.js'
import { Shell, useAuth } from './shell.js'

function ErrorText({ error }: { error: string }) {
  if (!error) return null
  return <p className="error" role="alert">{error}</p>
}

export function Landing() {
  const [config, setConfig] = useState<any>(null)
  useEffect(() => { api('/api/config').then(setConfig).catch(() => setConfig(null)) }, [])
  return (
    <Shell>
      <div className="page">
        <section className="hero">
          <div>
            <p className="muted">Collaborative IDE</p>
            <h1>Write together, run it, rewind any keystroke.</h1>
            <p>SyncForge is a browser IDE for a class or a team. Edits merge without a conflict dialog, even after a disconnect. Six languages run in a sandbox. The assistant reads the whole project.</p>
            <div className="row">
              <Link className="btn" to="/signup">Create an account</Link>
              <Link className="btn-quiet" to="/login">Log in</Link>
            </div>
          </div>
          <aside className="card">
            <h2>Try the classroom</h2>
            <p className="small">These accounts are verified and already share a starter project.</p>
            <ul className="list">
              {(config?.demoAccounts || []).map((account: any) => (
                <li key={account.email}>
                  <span><strong>{account.role}</strong><br /><span className="small">{account.email}</span></span>
                  <code className="small">{account.password}</code>
                </li>
              ))}
            </ul>
            {config?.missingSecrets?.length ? (
              <p className="small">Optional services are off until these secrets are set: {config.missingSecrets.join(', ')}. Email links appear on screen, and the assistant answers from the project index.</p>
            ) : null}
          </aside>
        </section>
      </div>
    </Shell>
  )
}

export function Login() {
  const { refresh } = useAuth()
  const navigate = useNavigate()
  const [params] = useSearchParams()
  const [email, setEmail] = useState('owner@syncforge.test')
  const [password, setPassword] = useState('OwnerPass123!')
  const [error, setError] = useState(params.get('error') === 'github_unconfigured' ? 'GitHub login needs GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET.' : '')
  const [config, setConfig] = useState<any>(null)
  useEffect(() => { api('/api/config').then(setConfig).catch(() => {}) }, [])
  return (
    <Shell>
      <div className="page" style={{ maxWidth: 520 }}>
        <h1>Log in</h1>
        <form className="card stack" onSubmit={async (event) => {
          event.preventDefault()
          setError('')
          try {
            await api('/api/auth/login', { body: { email, password } })
            await refresh()
            navigate('/app')
          } catch (err) {
            setError(err instanceof ApiError ? err.message : 'Login failed')
          }
        }}>
          <label className="field"><span>Email</span><input autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required /></label>
          <label className="field"><span>Password</span><input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required /></label>
          <ErrorText error={error} />
          <button className="btn" type="submit">Log in</button>
          <a href="/api/auth/github">Continue with GitHub</a>
          <div className="row"><Link to="/signup">Create an account</Link><Link to="/forgot">Forgot password</Link></div>
        </form>
        {config?.demoAccounts ? (
          <div className="stack" style={{ marginTop: 16 }}>
            <h2>Use a test account</h2>
            <div className="row">
              {config.demoAccounts.map((account: any) => (
                <button key={account.email} className="btn-quiet" type="button" onClick={() => { setEmail(account.email); setPassword(account.password) }}>
                  {account.role}
                </button>
              ))}
            </div>
          </div>
        ) : null}
      </div>
    </Shell>
  )
}

export function Signup() {
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [devUrl, setDevUrl] = useState('')
  return (
    <Shell>
      <div className="page" style={{ maxWidth: 520 }}>
        <h1>Create your account</h1>
        <form className="card stack" onSubmit={async (event) => {
          event.preventDefault()
          setError('')
          try {
            const res = await api<any>('/api/auth/signup', { body: { name, email, password } })
            setDevUrl(res.devUrl || '')
          } catch (err) {
            setError(err instanceof ApiError ? err.message : 'Could not sign up')
          }
        }}>
          <label className="field"><span>Name</span><input value={name} onChange={(e) => setName(e.target.value)} required /></label>
          <label className="field"><span>Email</span><input type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} required /></label>
          <label className="field"><span>Password</span><input type="password" autoComplete="new-password" minLength={8} value={password} onChange={(e) => setPassword(e.target.value)} required /></label>
          <ErrorText error={error} />
          <button className="btn" type="submit">Sign up</button>
        </form>
        {devUrl ? (
          <p className="notice" style={{ marginTop: 16 }}>
            Email delivery is not configured, so your verification link is here: <a href={devUrl}>Verify this address</a>
          </p>
        ) : null}
      </div>
    </Shell>
  )
}

export function Verify() {
  const [params] = useSearchParams()
  const token = params.get('token') || ''
  const [message, setMessage] = useState(token ? 'Verifying…' : 'Missing token')
  const [ok, setOk] = useState(false)
  useEffect(() => {
    if (!token) return
    api('/api/auth/verify', { body: { token } })
      .then(() => { setOk(true); setMessage('Email verified. You can log in.') })
      .catch((err) => setMessage(err instanceof ApiError ? err.message : 'Verification failed'))
  }, [token])
  return (
    <Shell>
      <div className="page" style={{ maxWidth: 520 }}>
        <h1>Verify email</h1>
        <p className={ok ? 'ok' : ''} role="status">{message}</p>
        <Link className="btn" to="/login">Go to login</Link>
      </div>
    </Shell>
  )
}

export function Forgot() {
  const [email, setEmail] = useState('')
  const [devUrl, setDevUrl] = useState('')
  const [message, setMessage] = useState('')
  return (
    <Shell>
      <div className="page" style={{ maxWidth: 520 }}>
        <h1>Reset password</h1>
        <form className="card stack" onSubmit={async (event) => {
          event.preventDefault()
          const res = await api<any>('/api/auth/forgot', { body: { email } })
          setMessage(res.message || 'Check your email')
          setDevUrl(res.devUrl || '')
        }}>
          <label className="field"><span>Email</span><input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required /></label>
          <button className="btn" type="submit">Send reset link</button>
        </form>
        {message ? <p role="status">{message}</p> : null}
        {devUrl ? <p className="notice">Mail is not configured. Use this one-time link: <a href={devUrl}>Reset password</a></p> : null}
      </div>
    </Shell>
  )
}

export function Reset() {
  const [params] = useSearchParams()
  const token = params.get('token') || ''
  const [password, setPassword] = useState('')
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  return (
    <Shell>
      <div className="page" style={{ maxWidth: 520 }}>
        <h1>Choose a new password</h1>
        <form className="card stack" onSubmit={async (event) => {
          event.preventDefault()
          setError('')
          try {
            await api('/api/auth/reset', { body: { token, password } })
            setMessage('Password updated. Log in with the new password.')
          } catch (err) {
            setError(err instanceof ApiError ? err.message : 'Reset failed')
          }
        }}>
          <label className="field"><span>New password</span><input type="password" minLength={8} value={password} onChange={(e) => setPassword(e.target.value)} required /></label>
          <ErrorText error={error} />
          <button className="btn" type="submit">Update password</button>
        </form>
        {message ? <p className="ok" role="status">{message} <Link to="/login">Log in</Link></p> : null}
      </div>
    </Shell>
  )
}

export function Invite() {
  const { token = '' } = useParams()
  const { user, refresh } = useAuth()
  const navigate = useNavigate()
  const [info, setInfo] = useState<any>(null)
  const [error, setError] = useState('')
  const [name, setName] = useState('')
  useEffect(() => {
    api(`/api/invites/${token}`).then(setInfo).catch((err) => setError(err instanceof ApiError ? err.message : 'Invite unavailable'))
  }, [token])
  return (
    <Shell>
      <div className="page" style={{ maxWidth: 560 }}>
        <h1>Join a workspace</h1>
        <ErrorText error={error} />
        {info ? (
          <div className="card stack">
            <p>Role <strong>{info.role}</strong> in <strong>{info.workspace?.name}</strong>{info.project ? `, project ${info.project.name}` : ''}.</p>
            <p className="small">Uses remaining: {info.remaining}. Expires {new Date(info.expiresAt).toLocaleString()}.</p>
            {info.role === 'guest' ? (
              <form className="stack" onSubmit={async (event) => {
                event.preventDefault()
                const res = await api<any>(`/api/invites/${token}/guest`, { body: { name } })
                await refresh()
                navigate(res.projectId ? `/p/${res.projectId}` : `/app`)
              }}>
                <label className="field"><span>Your name</span><input value={name} onChange={(e) => setName(e.target.value)} required /></label>
                <button className="btn" type="submit">Join as guest</button>
              </form>
            ) : user ? (
              <button className="btn" type="button" onClick={async () => {
                const res = await api<any>(`/api/invites/${token}/accept`, { method: 'POST', body: {} })
                navigate(res.projectId ? `/p/${res.projectId}` : `/app/w/${res.workspaceId}`)
              }}>Accept invite</button>
            ) : (
              <p>Log in or create an account, then open this link again. <Link to={`/login`}>Log in</Link></p>
            )}
          </div>
        ) : null}
      </div>
    </Shell>
  )
}
