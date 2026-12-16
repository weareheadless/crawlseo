import { z } from "zod";
import { authenticateServiceToken, requireProjectScope, ServiceAuthError } from "@/lib/auth/service-credentials";
import { BusinessKnowledgeError, businessKnowledgeFieldsSchema, readBusinessKnowledge, writeBusinessKnowledge } from "@/lib/projects/business-knowledge";
import { businessKnowledgeError } from "@/lib/projects/business-knowledge-response";

const id = z.string().min(1).max(120);
const base = { schemaVersion: z.literal("business-knowledge/1"), workspaceId: id, projectId: id, documentId: id };
const writeSchema = z.object({ ...base, kind: z.literal("document_write"), expectedRevision: z.number().int().min(0), idempotencyKey: z.string().min(8).max(240), reason: z.string().min(1).max(1000), changes: businessKnowledgeFieldsSchema }).strict();
const readSchema = z.object({ workspaceId: id, projectId: id, documentId: id,
  view: z.enum(["working", "accepted"]).default("working"),
  revision: z.string().regex(/^[1-9]\d*$/).transform(Number).refine((value) => Number.isSafeInteger(value), "revision must be a safe integer").optional(),
}).strict();

function bearer(req: Request) { return req.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1] ?? null; }
function errorResponse(error: unknown): Response {
  if (error instanceof ServiceAuthError) return businessKnowledgeError(error.statusCode, error.statusCode === 401 ? "UNAUTHENTICATED" : "FORBIDDEN", error.message);
  if (error instanceof BusinessKnowledgeError) {
    const status = error.code === "NOT_FOUND" ? 404 : error.code === "FORBIDDEN" ? 403 : error.code === "VALIDATION_FAILED" ? 400 : 409;
    return businessKnowledgeError(status, error.code, error.message, error.code === "REVISION_CONFLICT", error.currentRevision);
  }
  if (error instanceof z.ZodError) return businessKnowledgeError(400, "VALIDATION_FAILED", error.issues[0]?.message ?? "Invalid business knowledge request");
  return businessKnowledgeError(500, "UNAVAILABLE", "Business knowledge is temporarily unavailable", true);
}

async function principal(req: Request, scope: string) {
  const auth = await authenticateServiceToken(bearer(req));
  requireProjectScope(auth, scope);
  return auth;
}

export async function GET(req: Request) {
  try {
    const auth = await principal(req, "document:read");
    const params = Object.fromEntries(new URL(req.url).searchParams.entries());
    const query = readSchema.parse(params);
    if (auth.projectId !== query.projectId || auth.workspaceId !== query.workspaceId) return businessKnowledgeError(404, "NOT_FOUND", "Document not found");
    const document = await readBusinessKnowledge(query.projectId, query.documentId, query.revision, query.view);
    return Response.json(document, { headers: { "cache-control": "no-store" } });
  } catch (error) { return errorResponse(error); }
}

export async function POST(req: Request) {
  try {
    const raw: unknown = await req.json();
    const kind = typeof raw === "object" && raw !== null && "kind" in raw ? (raw as { kind?: unknown }).kind : undefined;
    if (kind === "document_write") {
      const auth = await principal(req, "document:write");
      const body = writeSchema.parse(raw);
      const document = await writeBusinessKnowledge(body, auth);
      return Response.json(document, { headers: { "cache-control": "no-store" } });
    }
    return businessKnowledgeError(400, "VALIDATION_FAILED", "Unknown business knowledge operation");
  } catch (error) { return errorResponse(error); }
}
