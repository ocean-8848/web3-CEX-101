import { Injectable, type OnModuleDestroy } from "@nestjs/common";
import type { Pool } from "pg";

import { ControlSwitchService } from "../application/control-switch-service.js";
import { MarketStatusService } from "../application/market-status-service.js";
import type { ControlSwitchRepository, SetControlSwitchCommand } from "../domain/control-switches.js";
import { RiskApplicationService } from "../application/risk-application-service.js";
import { RiskDecisionService } from "../application/risk-decision-service.js";
import { summarizeDecision, type ListRiskDecisionsQuery } from "../domain/decision.js";
import { RiskServiceError } from "../domain/errors.js";
import type { DecideWithdrawalRiskCommand } from "../domain/withdrawal-decision.js";
import type { MarketStatusRepository, SetMarketStatusCommand } from "../domain/market-status.js";
import type { ValidateSpotOrderRiskCommand } from "../domain/types.js";
import { HttpLedgerClient } from "../infrastructure/http-ledger-client.js";
import { HttpMarketDataReferencePriceProvider } from "../infrastructure/http-market-data-reference-price-provider.js";
import { InMemoryControlSwitchRepository } from "../infrastructure/in-memory-control-switch-repository.js";
import { InMemoryMarketStatusRepository } from "../infrastructure/in-memory-market-status-repository.js";
import { InMemoryRiskDecisionRepository } from "../infrastructure/in-memory-risk-decision-repository.js";
import { PostgresControlSwitchRepository } from "../infrastructure/postgres-control-switch-repository.js";
import { PostgresMarketStatusRepository } from "../infrastructure/postgres-market-status-repository.js";
import { PostgresRiskDecisionRepository } from "../infrastructure/postgres-risk-decision-repository.js";
import { createRiskPool } from "../infrastructure/postgres.js";

@Injectable()
export class RiskHttpService implements OnModuleDestroy {
  private readonly applicationService: RiskApplicationService;
  private readonly marketStatusRepository: MarketStatusRepository;
  private readonly pool?: Pool;
  readonly controlSwitches: ControlSwitchService;
  readonly decisions: RiskDecisionService;

  constructor() {
    // Market halt / resume overrides live in Postgres so they survive restarts;
    // RISK_MARKET_STATUS_STORE=memory keeps them in-process (tests, no DB).
    // The emergency switches share the store mode and the pool.
    const memory = process.env.RISK_MARKET_STATUS_STORE === "memory";
    this.pool = memory ? undefined : createRiskPool();
    this.marketStatusRepository = this.pool
      ? new PostgresMarketStatusRepository(this.pool)
      : new InMemoryMarketStatusRepository();
    const controlSwitchRepository: ControlSwitchRepository = this.pool
      ? new PostgresControlSwitchRepository(this.pool)
      : new InMemoryControlSwitchRepository();
    this.controlSwitches = new ControlSwitchService({
      repository: controlSwitchRepository,
      cacheMs: Number(process.env.RISK_CONTROL_SWITCH_CACHE_MS ?? "1000")
    });
    // The decision log shares the store mode and the pool.
    this.decisions = new RiskDecisionService({
      repository: this.pool
        ? new PostgresRiskDecisionRepository(this.pool)
        : new InMemoryRiskDecisionRepository(),
      withdrawalRules: {
        velocityWindowMs: Number(process.env.RISK_WITHDRAWAL_VELOCITY_WINDOW_MS ?? String(24 * 60 * 60 * 1000)),
        velocityReviewCount: Number(process.env.RISK_WITHDRAWAL_VELOCITY_REVIEW_COUNT ?? "5")
      }
    });
    this.applicationService = new RiskApplicationService(
      new HttpLedgerClient(process.env.LEDGER_SERVICE_BASE_URL ?? "http://127.0.0.1:3001"),
      {
        referencePriceProvider:
          process.env.RISK_REFERENCE_PRICE_MODE === "configured"
            ? undefined
            : new HttpMarketDataReferencePriceProvider(
                process.env.RISK_MARKET_DATA_URL ?? "http://127.0.0.1:3012"
              ),
        marketStatus: new MarketStatusService({
          repository: this.marketStatusRepository,
          cacheMs: Number(process.env.RISK_MARKET_STATUS_CACHE_MS ?? "1000")
        }),
        controlSwitches: this.controlSwitches
      }
    );
  }

  /**
   * Every validate call writes one row to the decision log. The response keeps
   * the old fields and adds `decision`; a failed check adds `decisionId` to the
   * error body.
   */
  async validateSpotOrder(command: ValidateSpotOrderRiskCommand) {
    const startedAt = Date.now();
    try {
      const result = await this.applicationService.validateSpotOrder(command);
      const decision = await this.decisions.recordSpotOrder({ command, result, startedAt });
      return { ...result, decision: summarizeDecision(decision) };
    } catch (error) {
      const decision = await this.decisions.recordSpotOrder({ command, error, startedAt });
      if (error instanceof RiskServiceError) {
        error.decisionId = decision.decisionId;
      }
      throw error;
    }
  }

  async decideWithdrawal(command: DecideWithdrawalRiskCommand) {
    return this.decisions.decideWithdrawal(command);
  }

  async listDecisions(query: ListRiskDecisionsQuery) {
    return this.decisions.listDecisions(query);
  }

  async getDecision(decisionId: string) {
    return this.decisions.getDecision(decisionId);
  }

  async listMarkets() {
    return this.applicationService.marketStatus.listMarkets();
  }

  async getMarket(market: string) {
    return this.applicationService.marketStatus.getMarket(market);
  }

  async setMarketStatus(command: SetMarketStatusCommand) {
    return this.applicationService.marketStatus.setStatus(command);
  }

  async getControlSwitches() {
    return this.controlSwitches.getState();
  }

  async setControlSwitch(command: SetControlSwitchCommand) {
    return this.controlSwitches.setSwitch(command);
  }

  async listControlSwitchEvents(limit?: number) {
    return this.controlSwitches.listEvents(limit);
  }

  async onModuleDestroy(): Promise<void> {
    await this.pool?.end();
  }
}
