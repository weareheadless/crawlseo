/** A local precondition failed before a request was sent. Switching accounts
 * or asking the model to repair its response cannot fix it. */
export class ChatDispatchError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "ChatDispatchError";
  }
}
