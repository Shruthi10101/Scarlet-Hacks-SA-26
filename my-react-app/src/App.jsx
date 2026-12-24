import { lazy, Suspense, Component } from 'react'
import { Routes, Route, Navigate } from 'react-router-dom'
import Layout from './components/Layout'
import OnboardingPage from './pages/OnboardingPage'

const Care = lazy(() => import('./pages/CarePage'))
const Monitoring = lazy(() => import('./pages/EdgeMonitoringPage'))

class MonitoringBoundary extends Component {
  state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  render() {
    if (this.state.failed)
      return (
        <p role="alert">
          Monitoring unavailable. <a href="/monitoring">Reload monitoring</a>
        </p>
      )
    return this.props.children
  }
}

export default function App() {
  return (
    <Layout>
      <Routes>
        <Route path="/onboarding" element={<OnboardingPage />} />
        <Route
          path="/monitoring"
          element={
            <MonitoringBoundary>
              <Suspense fallback={<p role="status">Loading monitoring…</p>}>
                <Monitoring />
              </Suspense>
            </MonitoringBoundary>
          }
        />
        <Route
          path="/care"
          element={
            <MonitoringBoundary>
              <Suspense fallback={<p>Loading account…</p>}>
                <Care />
              </Suspense>
            </MonitoringBoundary>
          }
        />
        <Route path="*" element={<Navigate to="/onboarding" replace />} />
      </Routes>
    </Layout>
  )
}
