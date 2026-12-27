/** A refusal or failure that both REST and MCP report in the same shape. */
export class AppError extends Error {
  code: string;
  details: Record<string, unknown>;
  next_step: string;
  status: number;
  constructor(code: string, message: string, details: Record<string, unknown> = {}, next_step = "", status = 400) {
    super(message);
    this.code = code;
    this.details = details;
    this.next_step = next_step;
    this.status = status;
  }
  toJSON() {
    return { code: this.code, message: this.message, details: this.details, next_step: this.next_step };
  }
}
