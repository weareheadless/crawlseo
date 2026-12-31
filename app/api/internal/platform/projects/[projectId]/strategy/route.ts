import { readMarketingStrategy } from "@/lib/platform/marketing-strategy";
import { dashboardHistory } from "@/lib/platform/marketing-history";

export async function GET(req: Request, { params }: { params: Promise<{ projectId: string }> }) {
  return readMarketingStrategy(req, (await params).projectId, dashboardHistory);
}
