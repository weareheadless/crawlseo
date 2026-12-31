import { readMarketingStrategy } from "@/lib/platform/marketing-strategy";

export async function GET(req: Request, { params }: { params: Promise<{ projectId: string }> }) {
  return readMarketingStrategy(req, (await params).projectId, "scope");
}
