import { createFileRoute } from "@tanstack/react-router";

import { getPocketWiseAuthEnvironment } from "@/lib/server/cloudflare-auth-env";
import { handleGoogleLogin } from "@/lib/server/pocketwise-auth";

export const Route = createFileRoute("/api/auth/google")({
  server: {
    handlers: {
      POST: ({ request }) => handleGoogleLogin(request, getPocketWiseAuthEnvironment(request)),
    },
  },
});
