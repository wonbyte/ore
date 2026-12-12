// ore-install, the install site's Worker. The handler is in site.mjs: an
// entry module exports only its handler, as the runtime reads every named
// export as an entrypoint.

import { createHandler } from "./site.mjs";

const handle = createHandler();

export default {
  /** @param {Request} request */
  fetch: (request) => handle(request),
};
