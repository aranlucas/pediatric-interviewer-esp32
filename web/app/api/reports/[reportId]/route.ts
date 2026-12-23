import { workerContext } from "@/lib/worker-context";
import { createReportHandler } from "@/lib/report-handler";

export const dynamic = "force-dynamic";

export const GET = createReportHandler(workerContext);
