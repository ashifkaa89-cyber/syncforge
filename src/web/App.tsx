import { Route, Routes } from 'react-router-dom'
import { Forgot, Invite, Landing, Login, Reset, Signup, Verify } from './auth.js'
import { Ide } from './ide.js'
import { Dashboard, Workspace, Workspaces } from './workspace.js'

export function App() {
  return (
    <Routes>
      <Route path="/" element={<Landing />} />
      <Route path="/login" element={<Login />} />
      <Route path="/signup" element={<Signup />} />
      <Route path="/verify" element={<Verify />} />
      <Route path="/forgot" element={<Forgot />} />
      <Route path="/reset" element={<Reset />} />
      <Route path="/invite/:token" element={<Invite />} />
      <Route path="/app" element={<Workspaces />} />
      <Route path="/app/w/:workspaceId" element={<Workspace />} />
      <Route path="/app/w/:workspaceId/dashboard" element={<Dashboard />} />
      <Route path="/p/:projectId" element={<Ide />} />
    </Routes>
  )
}
