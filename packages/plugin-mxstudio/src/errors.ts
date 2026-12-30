/** An error with advice: the message says what failed, the hint says what to run. `status` is the HTTP status when the tools API answered. */
export class MxError extends Error {
  readonly hint: string | undefined;
  readonly status: number | undefined;
  constructor(message: string, hint?: string, status?: number) {
    super(message);
    this.name = 'MxError';
    this.hint = hint;
    this.status = status;
  }
}
