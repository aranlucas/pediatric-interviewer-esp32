import { workerContext } from "@/lib/worker-context";
import { createSessionHandler } from "@/lib/session-handler";

export const dynamic = "force-dynamic";

export const POST = createSessionHandler(workerContext);
