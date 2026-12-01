import { createFileRoute } from "@tanstack/react-router";

import { getPocketWiseAuthEnvironment } from "@/lib/server/cloudflare-auth-env";
import { handleAuthLogout } from "@/lib/server/pocketwise-auth";

export const Route = createFileRoute("/api/auth/logout")({
  server: {
    handlers: {
      POST: ({ request }) => handleAuthLogout(request, getPocketWiseAuthEnvironment(request)),
    },
  },
});
