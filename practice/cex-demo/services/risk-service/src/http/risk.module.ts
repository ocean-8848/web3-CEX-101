import { Module } from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";

import { ControlSwitchController } from "./control-switch.controller.js";
import { RiskController } from "./risk.controller.js";
import { RiskDecisionController } from "./risk-decision.controller.js";
import { RiskExceptionFilter } from "./risk-exception.filter.js";
import { RiskHttpService } from "./risk-http.service.js";
import { InternalServiceAuthGuard } from "./internal-service-auth.guard.js";
import { SurveillanceHttpService } from "./surveillance-http.service.js";
import { SurveillanceController } from "./surveillance.controller.js";

@Module({
  controllers: [RiskController, RiskDecisionController, SurveillanceController, ControlSwitchController],
  providers: [
    RiskHttpService,
    SurveillanceHttpService,
    RiskExceptionFilter,
    InternalServiceAuthGuard,
    {
      provide: APP_GUARD,
      useExisting: InternalServiceAuthGuard
    }
  ]
})
export class RiskModule {}
