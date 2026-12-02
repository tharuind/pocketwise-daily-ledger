import { createFileRoute } from "@tanstack/react-router";

import { getPocketWiseAuthEnvironment } from "@/lib/server/cloudflare-auth-env";
import { handleEmailChallenge } from "@/lib/server/pocketwise-auth";

export const Route = createFileRoute("/api/auth/email/challenge")({
  server: {
    handlers: {
      POST: ({ request }) => handleEmailChallenge(request, getPocketWiseAuthEnvironment(request)),
    },
  },
});
