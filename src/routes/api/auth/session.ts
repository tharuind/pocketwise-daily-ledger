import { createFileRoute } from "@tanstack/react-router";

import { getPocketWiseAuthEnvironment } from "@/lib/server/cloudflare-auth-env";
import { handleAuthSession } from "@/lib/server/pocketwise-auth";

export const Route = createFileRoute("/api/auth/session")({
  server: {
    handlers: {
      GET: ({ request }) => handleAuthSession(request, getPocketWiseAuthEnvironment(request)),
    },
  },
});
