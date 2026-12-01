import { createFileRoute } from "@tanstack/react-router";

import { getPocketWiseAuthEnvironment } from "@/lib/server/cloudflare-auth-env";
import { handleLedgerGet, handleLedgerPut } from "@/lib/server/ledger-api";

export const Route = createFileRoute("/api/ledger")({
  server: {
    handlers: {
      GET: ({ request }) => handleLedgerGet(request, getPocketWiseAuthEnvironment(request)),
      PUT: ({ request }) => handleLedgerPut(request, getPocketWiseAuthEnvironment(request)),
    },
  },
});
