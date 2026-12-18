/** An error with a code the app can act on ("cancelled", "network", "checksum", …). */
export class RpcError extends Error {
  constructor(
    message: string,
    readonly code: string = "error",
  ) {
    super(message);
  }
}
