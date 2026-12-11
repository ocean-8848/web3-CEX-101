import { Body, Controller, Get, Param, Post, Query, UseFilters } from "@nestjs/common";

import type { RiskAction, RiskDecisionScene } from "../domain/decision.js";
import type { DecideWithdrawalRiskRequestDto } from "./dto.js";
import { RiskExceptionFilter } from "./risk-exception.filter.js";
import { RiskHttpService } from "./risk-http.service.js";

@UseFilters(RiskExceptionFilter)
@Controller("/api/v1/risk")
export class RiskDecisionController {
  constructor(private readonly riskHttpService: RiskHttpService) {}

  /** withdrawal-v1: allow / review / deny with reason codes. Idempotent per withdrawalId. */
  @Post("/withdrawals/decide")
  async decideWithdrawal(@Body() body: DecideWithdrawalRiskRequestDto) {
    return this.riskHttpService.decideWithdrawal(body);
  }

  /** The decision log, newest first. Filter by scene, userId, referenceId, action. */
  @Get("/decisions")
  async listDecisions(
    @Query("scene") scene?: string,
    @Query("userId") userId?: string,
    @Query("referenceId") referenceId?: string,
    @Query("action") action?: string,
    @Query("since") since?: string,
    @Query("limit") limit?: string
  ) {
    return this.riskHttpService.listDecisions({
      scene: scene as RiskDecisionScene | undefined,
      subjectId: userId,
      referenceId,
      action: action as RiskAction | undefined,
      since,
      limit: limit === undefined ? undefined : Number(limit)
    });
  }

  @Get("/decisions/:decisionId")
  async getDecision(@Param("decisionId") decisionId: string) {
    return this.riskHttpService.getDecision(decisionId);
  }
}
