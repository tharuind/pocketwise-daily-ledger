import { createFileRoute } from "@tanstack/react-router";

import { getPocketWiseAuthEnvironment } from "@/lib/server/cloudflare-auth-env";
import { handleEmailRegister } from "@/lib/server/pocketwise-auth";

export const Route = createFileRoute("/api/auth/email/register")({
  server: {
    handlers: {
      POST: ({ request }) => handleEmailRegister(request, getPocketWiseAuthEnvironment(request)),
    },
  },
});
