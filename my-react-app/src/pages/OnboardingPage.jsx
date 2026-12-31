import { Link } from 'react-router-dom'
import { Activity, Brain, ShieldAlert } from 'lucide-react'

export default function OnboardingPage() {
  return (
    <div className="landing-page">
      {/* HERO */}
      <section className="landing-hero">
        <p className="landing-eyebrow">SignalCare</p>

        <h1 className="landing-title">Understand observable movement patterns.</h1>

        <p className="landing-subtitle">
          SignalCare is an experimental behavioral observation tool for consenting adults. Try local
          video or camera-based pose monitoring. It is not a diagnostic or emergency service.
        </p>

        <div className="landing-actions">
          <Link to="/monitoring" className="primary-btn landing-cta">
            Try monitoring
          </Link>
        </div>
      </section>

      {/* FEATURES */}
      <section className="landing-features">
        <div className="landing-feature-card">
          <div className="landing-icon">
            <Activity size={20} />
          </div>
          <h3>Real-time behavioral tracking</h3>
          <p>Observes visible torso orientation and movement from camera or local video.</p>
        </div>

        <div className="landing-feature-card">
          <div className="landing-icon">
            <Brain size={20} />
          </div>
          <h3>Session baseline</h3>
          <p>
            Six qualifying 30-second windows start an experimental comparison for one person. Each new
            source starts fresh.
          </p>
        </div>

        <div className="landing-feature-card">
          <div className="landing-icon">
            <ShieldAlert size={20} />
          </div>
          <h3>Reviewable observations</h3>
          <p>
            Review changes in movement and posture locally. No automatic fall alerts or emergency
            messages are sent.
          </p>
        </div>
      </section>

      {/* VALUE STATEMENT */}
      <section className="landing-bottom">
        <p>
          Get consent from everyone in view. Keep one person in frame and stop before changing subjects.
        </p>
      </section>
    </div>
  )
}
