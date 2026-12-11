import type { Pool } from "pg";

import type {
  ListRiskDecisionsQuery,
  RiskAction,
  RiskDecision,
  RiskDecisionMode,
  RiskDecisionRepository,
  RiskDecisionScene
} from "../domain/decision.js";

interface RiskDecisionRow {
  decision_id: string;
  scene: string;
  subject_id: string;
  reference_id: string | null;
  action: string;
  reasons: RiskDecision["reasons"];
  rule_set_version: string;
  mode: string;
  degraded: boolean;
  latency_ms: number;
  input: Record<string, unknown>;
  checks: RiskDecision["checks"] | null;
  created_at: Date | string;
}

const COLUMNS = `decision_id, scene, subject_id, reference_id, action, reasons, rule_set_version,
  mode, degraded, latency_ms, input, checks, created_at`;

/** Table `risk_decisions` (see sql/002_risk_decisions.sql). */
export class PostgresRiskDecisionRepository implements RiskDecisionRepository {
  constructor(private readonly pool: Pool) {}

  async save(decision: RiskDecision): Promise<void> {
    await this.pool.query(
      `insert into risk_decisions (${COLUMNS})
       values ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11::jsonb, $12::jsonb, $13)`,
      [
        decision.decisionId,
        decision.scene,
        decision.subjectId,
        decision.referenceId ?? null,
        decision.action,
        JSON.stringify(decision.reasons),
        decision.ruleSetVersion,
        decision.mode,
        decision.degraded,
        Math.round(decision.latencyMs),
        JSON.stringify(decision.input),
        decision.checks ? JSON.stringify(decision.checks) : null,
        decision.createdAt
      ]
    );
  }

  async get(decisionId: string): Promise<RiskDecision | null> {
    const result = await this.pool.query<RiskDecisionRow>(
      `select ${COLUMNS} from risk_decisions where decision_id = $1`,
      [decisionId]
    );
    const row = result.rows[0];
    return row ? mapRow(row) : null;
  }

  async list(query: ListRiskDecisionsQuery): Promise<RiskDecision[]> {
    const where: string[] = [];
    const values: unknown[] = [];
    const add = (sql: string, value: unknown) => {
      values.push(value);
      where.push(`${sql} $${values.length}`);
    };
    if (query.scene) add("scene =", query.scene);
    if (query.subjectId) add("subject_id =", query.subjectId);
    if (query.referenceId) add("reference_id =", query.referenceId);
    if (query.action) add("action =", query.action);
    if (query.since) add("created_at >=", query.since);
    values.push(query.limit ?? 50);

    const result = await this.pool.query<RiskDecisionRow>(
      `select ${COLUMNS} from risk_decisions
        ${where.length > 0 ? `where ${where.join(" and ")}` : ""}
        order by created_at desc
        limit $${values.length}`,
      values
    );
    return result.rows.map(mapRow);
  }
}

function mapRow(row: RiskDecisionRow): RiskDecision {
  return {
    decisionId: row.decision_id,
    scene: row.scene as RiskDecisionScene,
    subjectId: row.subject_id,
    ...(row.reference_id ? { referenceId: row.reference_id } : {}),
    action: row.action as RiskAction,
    reasons: row.reasons ?? [],
    ruleSetVersion: row.rule_set_version,
    mode: row.mode as RiskDecisionMode,
    degraded: row.degraded,
    latencyMs: row.latency_ms,
    input: row.input ?? {},
    ...(row.checks ? { checks: row.checks } : {}),
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : new Date(row.created_at).toISOString()
  };
}
