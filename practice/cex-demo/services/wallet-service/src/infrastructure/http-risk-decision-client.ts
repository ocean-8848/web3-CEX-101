import type {
  WithdrawalRiskDecisionClient,
  WithdrawalRiskDecisionRequest,
  WithdrawalRiskDecisionResult
} from "../domain/risk-decision-client.js";
import { buildInternalServiceHeaders } from "./internal-service-request.js";

const PATH = "/api/v1/risk/withdrawals/decide";

export class HttpRiskDecisionClient implements WithdrawalRiskDecisionClient {
  constructor(
    private readonly baseUrl: string,
    private readonly timeoutMs = 1500
  ) {}

  async decideWithdrawal(request: WithdrawalRiskDecisionRequest): Promise<WithdrawalRiskDecisionResult> {
    const body = JSON.stringify(request);
    const response = await fetch(`${this.baseUrl}${PATH}`, {
      method: "POST",
      headers: buildInternalServiceHeaders({
        method: "POST",
        path: PATH,
        rawBody: body,
        headers: { "content-type": "application/json" }
      }),
      body,
      signal: AbortSignal.timeout(this.timeoutMs)
    });

    if (!response.ok) {
      const payload = (await response.json().catch(() => ({}))) as { code?: string; message?: string };
      throw new Error(
        `risk-service withdrawal decision failed (${response.status} ${payload.code ?? "UNKNOWN"}): ${payload.message ?? response.statusText}`
      );
    }

    const payload = (await response.json()) as WithdrawalRiskDecisionResult;
    return {
      decisionId: payload.decisionId,
      action: payload.action,
      reasons: (payload.reasons ?? []).map((reason) => ({ code: reason.code, message: reason.message })),
      ruleSetVersion: payload.ruleSetVersion
    };
  }
}
