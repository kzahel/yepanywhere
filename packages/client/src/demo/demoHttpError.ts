/** A refusal the demo answers as the server would, with an HTTP status. */
export class DemoHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "DemoHttpError";
    this.status = status;
  }
}
