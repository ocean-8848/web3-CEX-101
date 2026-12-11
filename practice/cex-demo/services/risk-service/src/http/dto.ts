import type { OrderSide, OrderType, SpotMarket, StpMode, TimeInForce } from "@web3-cex/domain";

import type { MarketStatusOverrideValue } from "../domain/market-status.js";

export interface ValidateSpotOrderRiskRequestDto {
  userId: string;
  accountId: string;
  market: SpotMarket;
  side: OrderSide;
  type: OrderType;
  timeInForce?: TimeInForce;
  price?: string;
  quantity: string;
  referencePrice?: string;
  postOnly?: boolean;
  stpMode?: StpMode;
  triggerPrice?: string;
}

export interface SetMarketStatusRequestDto {
  status: MarketStatusOverrideValue;
  reason?: string;
  operator?: string;
}

export interface DecideWithdrawalRiskRequestDto {
  withdrawalId: string;
  userId: string;
  assetCode: string;
  network: string;
  amount: string;
  riskScore: number;
  riskLevel: "low" | "medium" | "high" | "blocked";
  riskReasonCodes?: string[];
  requiredApprovals: number;
  mode?: "enforce" | "shadow";
}
