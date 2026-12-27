/** A refusal or failure that both REST and MCP report in the same shape. */
export class AppError extends Error {
  constructor(
    public code: string,
    message: string,
    public details: Record<string, unknown> = {},
    public next_step = "",
    public status = 400,
  ) {
    super(message);
  }
  toJSON() {
    return { code: this.code, message: this.message, details: this.details, next_step: this.next_step };
  }
}
