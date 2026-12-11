import { Badge } from "@web3-cex/web-ui";

/** KYT reason as stored by wallet-service (withdrawal.riskReasons). */
export interface RiskReason {
  code: string;
  score: number;
  message: string;
}

const LEVEL: Record<string, { label: string; tone: "positive" | "warning" | "negative" | "neutral" }> = {
  low: { label: "低风险", tone: "positive" },
  medium: { label: "中风险", tone: "warning" },
  high: { label: "高风险", tone: "negative" },
  blocked: { label: "已拦截", tone: "negative" }
};

export const RISK_LEVEL_OPTIONS = [
  { value: "low", label: "低风险" },
  { value: "medium", label: "中风险" },
  { value: "high", label: "高风险" },
  { value: "blocked", label: "已拦截" }
];

export function RiskBadge(props: { level: string | undefined; score?: number }) {
  if (!props.level) {
    return <span className="muted small">未评估</span>;
  }
  const item = LEVEL[props.level] ?? { label: props.level, tone: "neutral" as const };
  return (
    <Badge tone={item.tone} title={props.score !== undefined ? `风险分 ${props.score}` : undefined}>
      {item.label}
      {props.score !== undefined ? ` · ${props.score}` : ""}
    </Badge>
  );
}

export function RiskReasonList(props: { reasons: RiskReason[] | undefined }) {
  const reasons = props.reasons ?? [];
  if (reasons.length === 0) {
    return <span className="muted">没有命中任何规则</span>;
  }
  return (
    <ul className="risk-list">
      {reasons.map((reason) => (
        <li key={reason.code} className={reason.score > 0 ? "warn" : "ok"}>
          {reason.score > 0 ? `+${reason.score}` : "✓"} {reason.message} <code className="small">{reason.code}</code>
        </li>
      ))}
    </ul>
  );
}

/** risk-service decision that wallet-service stores in withdrawal.metadata.riskDecision. */
export interface StoredRiskDecision {
  mode?: string;
  decisionId?: string;
  action?: string;
  reasonCodes?: string[];
  ruleSetVersion?: string;
  degraded?: boolean;
  error?: string;
}

const ACTION: Record<string, { label: string; tone: "positive" | "warning" | "negative" | "neutral" }> = {
  allow: { label: "放行", tone: "positive" },
  challenge: { label: "挑战", tone: "warning" },
  review: { label: "转审核", tone: "warning" },
  hold: { label: "暂扣", tone: "warning" },
  deny: { label: "拒绝", tone: "negative" }
};

export function RiskDecisionSummary(props: { decision: StoredRiskDecision | undefined }) {
  const decision = props.decision;
  if (!decision) {
    return <span className="muted small">未接入风控决策（WITHDRAWAL_RISK_DECISION_MODE=off）</span>;
  }
  const action = ACTION[decision.action ?? ""] ?? { label: decision.action ?? "未知", tone: "neutral" as const };
  return (
    <div>
      <Badge tone={action.tone}>{action.label}</Badge>{" "}
      <span className="muted small">
        {decision.mode === "enforce" ? "执行模式" : "影子模式（只记录）"}
        {decision.ruleSetVersion ? ` · ${decision.ruleSetVersion}` : ""}
        {decision.decisionId ? ` · ${decision.decisionId}` : ""}
      </span>
      {decision.degraded ? (
        <p className="muted small">风控服务调用失败，按人工审核处理：{decision.error}</p>
      ) : (decision.reasonCodes ?? []).length > 0 ? (
        <ul className="risk-list">
          {(decision.reasonCodes ?? []).map((code) => (
            <li key={code} className="warn">
              <code className="small">{code}</code>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
