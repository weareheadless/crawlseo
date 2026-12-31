import { readPageImpact } from "@/lib/platform/page-impact";

export async function GET(req: Request, { params }: { params: Promise<{ projectId: string }> }) {
  return readPageImpact(req, (await params).projectId);
}
