import type { ListRiskDecisionsQuery, RiskDecision, RiskDecisionRepository } from "../domain/decision.js";

/** Keeps the newest rows only, so a long demo run does not grow without limit. */
export class InMemoryRiskDecisionRepository implements RiskDecisionRepository {
  private readonly decisions: RiskDecision[] = [];

  constructor(private readonly maxRows = 10_000) {}

  async save(decision: RiskDecision): Promise<void> {
    this.decisions.push(structuredClone(decision));
    if (this.decisions.length > this.maxRows) {
      this.decisions.splice(0, this.decisions.length - this.maxRows);
    }
  }

  async get(decisionId: string): Promise<RiskDecision | null> {
    const found = this.decisions.find((decision) => decision.decisionId === decisionId);
    return found ? structuredClone(found) : null;
  }

  async list(query: ListRiskDecisionsQuery): Promise<RiskDecision[]> {
    const limit = query.limit ?? 50;
    const result: RiskDecision[] = [];
    for (let index = this.decisions.length - 1; index >= 0 && result.length < limit; index -= 1) {
      const decision = this.decisions[index]!;
      if (query.scene && decision.scene !== query.scene) continue;
      if (query.subjectId && decision.subjectId !== query.subjectId) continue;
      if (query.referenceId && decision.referenceId !== query.referenceId) continue;
      if (query.action && decision.action !== query.action) continue;
      if (query.since && decision.createdAt < query.since) continue;
      result.push(structuredClone(decision));
    }
    return result;
  }
}
