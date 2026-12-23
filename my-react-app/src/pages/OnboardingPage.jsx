import React from "react";
import { Link } from "react-router-dom";
import { Activity, Brain, ShieldAlert } from "lucide-react";

export default function OnboardingPage() {
  return (
    <div className="landing-page">
      {/* HERO */}
      <section className="landing-hero">
        <p className="landing-eyebrow">SignalCare</p>

        <h1 className="landing-title">
          Understand observable movement patterns.
        </h1>

        <p className="landing-subtitle">
          SignalCare is an experimental behavioral observation tool for consenting adults. Try local video or camera-based pose monitoring. It is not a diagnostic or emergency service.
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
          <p>
            Observes visible torso orientation and movement from camera or local video.
          </p>
        </div>

        <div className="landing-feature-card">
          <div className="landing-icon">
            <Brain size={20} />
          </div>
          <h3>Personal baselines (planned)</h3>
          <p>
            Future releases will compare observations against individual movement history.
          </p>
        </div>

        <div className="landing-feature-card">
          <div className="landing-icon">
            <ShieldAlert size={20} />
          </div>
          <h3>Reviewable observations</h3>
          <p>
            Surfaces possible fall-like transitions for review; these do not confirm a fall.
          </p>
        </div>
      </section>

      {/* VALUE STATEMENT */}
      <section className="landing-bottom">
        <p>
          Instead of reacting to visible symptoms, SignalCare helps caregivers
          act on early signals.
        </p>
      </section>
    </div>
  );
}