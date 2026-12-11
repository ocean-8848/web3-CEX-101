-- risk-service: decision log. One row per risk decision (spot order validate,
-- withdrawal decide). Rows are append-only; replay and audit read them.

CREATE TABLE risk_decisions (
    decision_id uuid NOT NULL,
    scene text NOT NULL,
    subject_id text NOT NULL,
    reference_id text,
    action text NOT NULL,
    reasons jsonb DEFAULT '[]'::jsonb NOT NULL,
    rule_set_version text NOT NULL,
    mode text DEFAULT 'enforce'::text NOT NULL,
    degraded boolean DEFAULT false NOT NULL,
    latency_ms integer DEFAULT 0 NOT NULL,
    input jsonb DEFAULT '{}'::jsonb NOT NULL,
    checks jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT risk_decisions_pkey PRIMARY KEY (decision_id),
    CONSTRAINT risk_decisions_scene_check CHECK ((scene = ANY (ARRAY['spot_order'::text, 'withdrawal'::text]))),
    CONSTRAINT risk_decisions_action_check CHECK ((action = ANY (ARRAY['allow'::text, 'challenge'::text, 'review'::text, 'hold'::text, 'deny'::text]))),
    CONSTRAINT risk_decisions_mode_check CHECK ((mode = ANY (ARRAY['enforce'::text, 'shadow'::text])))
);

CREATE INDEX idx_risk_decisions_subject ON risk_decisions USING btree (scene, subject_id, created_at DESC);
CREATE INDEX idx_risk_decisions_reference ON risk_decisions USING btree (scene, reference_id);
CREATE INDEX idx_risk_decisions_action ON risk_decisions USING btree (action, created_at DESC);
