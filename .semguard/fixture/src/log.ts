// Examples for .semguard/rules/no-logged-secrets.dl: a function
// named bad... is caught, one named good... is not.

declare const logger: { info(m: string, f?: object): void };
declare const context: { logger: typeof logger; request: Request };
export function bad(token: string, request: Request) {
  logger.info("signin", { token });
  context.logger.info("req", { ip: request.headers.get("cf-connecting-ip") });
  console.error(
    JSON.stringify({ msg: "x", auth: request.headers.get("authorization") }),
  );
}
export function good(tokenId: string) {
  logger.info("signin", { tokenId });
  console.error(JSON.stringify({ msg: "x", error: "nope" }));
}
