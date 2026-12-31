import { NavLink } from 'react-router-dom'
import { Activity, Sparkles, Video } from 'lucide-react'

// Set VITE_CONNECTED_CARE=off for a static demo that has no backend.
const connectedCare = import.meta.env.VITE_CONNECTED_CARE !== 'off'

export default function Layout({ children }) {
  const navItems = [
    { to: '/onboarding', label: 'Getting started', icon: <Sparkles size={18} /> },
    { to: '/monitoring', label: 'Local monitoring', icon: <Video size={18} /> },
    ...(connectedCare ? [{ to: '/care', label: 'Connected care', icon: <Activity size={18} /> }] : []),
  ]
  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-icon">
            <Activity size={18} />
          </div>
          <div>
            <h1>SignalCare</h1>
            <p>Local movement observations</p>
          </div>
        </div>

        <nav className="nav">
          {navItems.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              className={({ isActive }) => (isActive ? 'nav-link active' : 'nav-link')}
            >
              {item.icon}
              <span>{item.label}</span>
            </NavLink>
          ))}
        </nav>
      </aside>

      <div className="main-content">{children}</div>
    </div>
  )
}
