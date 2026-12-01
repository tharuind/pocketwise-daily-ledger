import { createFileRoute } from "@tanstack/react-router";

import { getPocketWiseAuthEnvironment } from "@/lib/server/cloudflare-auth-env";
import { handleAuthCsrfChallenge } from "@/lib/server/pocketwise-auth";

export const Route = createFileRoute("/api/auth/csrf")({
  server: {
    handlers: {
      GET: ({ request }) => handleAuthCsrfChallenge(request, getPocketWiseAuthEnvironment(request)),
    },
  },
});
