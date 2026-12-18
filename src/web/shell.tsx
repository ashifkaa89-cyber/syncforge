import { createContext, useContext, useEffect, useMemo, useState } from 'react'
import { Link, NavLink, useNavigate } from 'react-router-dom'
import { api } from './api.js'

export type User = { id: string; email: string; name: string }

type AuthValue = {
  user: User | null
  ready: boolean
  refresh: () => Promise<void>
  logout: () => Promise<void>
}

const AuthContext = createContext<AuthValue | null>(null)

export function useAuth() {
  const value = useContext(AuthContext)
  if (!value) throw new Error('AuthProvider missing')
  return value
}

export function ThemeToggle() {
  const [theme, setTheme] = useState(() => document.documentElement.dataset.theme || 'light')
  useEffect(() => {
    const stored = localStorage.getItem('sf-theme')
    const next = stored || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
    document.documentElement.dataset.theme = next
    setTheme(next)
  }, [])
  return (
    <button
      className="btn-quiet"
      type="button"
      onClick={() => {
        const next = theme === 'dark' ? 'light' : 'dark'
        document.documentElement.dataset.theme = next
        localStorage.setItem('sf-theme', next)
        setTheme(next)
      }}
    >
      {theme === 'dark' ? 'Light theme' : 'Dark theme'}
    </button>
  )
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null)
  const [ready, setReady] = useState(false)
  const refresh = async () => {
    try {
      const res = await api<{ user: User }>('/api/auth/me')
      setUser(res.user)
    } catch {
      setUser(null)
    } finally {
      setReady(true)
    }
  }
  useEffect(() => { void refresh() }, [])
  const value = useMemo<AuthValue>(() => ({
    user,
    ready,
    refresh,
    logout: async () => {
      await api('/api/auth/logout', { method: 'POST', body: {} })
      setUser(null)
    },
  }), [user, ready])
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export function Shell({ children }: { children: React.ReactNode }) {
  const { user, logout } = useAuth()
  const navigate = useNavigate()
  return (
    <>
      <a className="skip" href="#main">Skip to content</a>
      <header className="topbar">
        <Link className="brand" to="/">Sync<span>Forge</span></Link>
        <nav className="row" aria-label="Primary">
          <NavLink to="/app">Workspaces</NavLink>
        </nav>
        <div className="grow" />
        <ThemeToggle />
        {user ? (
          <>
            <span className="small">{user.name}</span>
            <button className="btn-quiet" type="button" onClick={() => { void logout().then(() => navigate('/')) }}>Log out</button>
          </>
        ) : (
          <Link className="btn" to="/login">Log in</Link>
        )}
      </header>
      <main id="main">{children}</main>
    </>
  )
}

export function RequireAuth({ children }: { children: React.ReactNode }) {
  const { user, ready } = useAuth()
  const navigate = useNavigate()
  useEffect(() => {
    if (ready && !user) navigate('/login')
  }, [ready, user, navigate])
  if (!ready) return <p className="page">Loading your session…</p>
  if (!user) return null
  return <>{children}</>
}
