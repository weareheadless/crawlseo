/** An error the platform provisioning routes can answer with its HTTP status. */
export class PlatformHttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
    this.name = "PlatformHttpError";
  }
}
