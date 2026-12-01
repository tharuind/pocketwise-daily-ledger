import type { PocketWiseAuthEnvironment } from "./pocketwise-auth";

interface NitroCloudflareRequest extends Request {
  runtime?: {
    cloudflare?: {
      env?: PocketWiseAuthEnvironment;
    };
  };
}

/** Read Cloudflare bindings from Nitro's request-scoped Worker runtime context. */
export function getPocketWiseAuthEnvironment(request: Request): PocketWiseAuthEnvironment {
  return ((request as NitroCloudflareRequest).runtime?.cloudflare?.env ?? {}) as PocketWiseAuthEnvironment;
}
