export class RiskServiceError extends Error {
  /** Set by the HTTP layer after the failed check is written to the decision log. */
  decisionId?: string;

  constructor(
    readonly code: string,
    readonly statusCode: number,
    message: string
  ) {
    super(message);
    this.name = "RiskServiceError";
  }
}
