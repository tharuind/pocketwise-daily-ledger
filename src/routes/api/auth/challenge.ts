import { createFileRoute } from "@tanstack/react-router";

import { getPocketWiseAuthEnvironment } from "@/lib/server/cloudflare-auth-env";
import { handleAuthChallenge } from "@/lib/server/pocketwise-auth";

export const Route = createFileRoute("/api/auth/challenge")({
  server: {
    handlers: {
      GET: ({ request }) => handleAuthChallenge(request, getPocketWiseAuthEnvironment(request)),
    },
  },
});
