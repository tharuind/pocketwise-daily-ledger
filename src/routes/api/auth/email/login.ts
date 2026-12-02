import { createFileRoute } from "@tanstack/react-router";

import { getPocketWiseAuthEnvironment } from "@/lib/server/cloudflare-auth-env";
import { handleEmailLogin } from "@/lib/server/pocketwise-auth";

export const Route = createFileRoute("/api/auth/email/login")({
  server: {
    handlers: {
      POST: ({ request }) => handleEmailLogin(request, getPocketWiseAuthEnvironment(request)),
    },
  },
});
