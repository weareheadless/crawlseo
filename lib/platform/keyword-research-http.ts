import { noStore } from "@/lib/platform/internal-auth";
import { ArticleResearchNotFoundError, ArticleResearchValidationError } from "@/lib/dataforseo/article-research";

/** Keyword research errors as platform responses: unknown run 404, a refused request 422. */
export function researchError(error: unknown): Response {
  if (error instanceof ArticleResearchNotFoundError) return noStore({ error: error.message || "Run not found" }, 404);
  if (error instanceof ArticleResearchValidationError) return noStore({ error: error.message }, 422);
  throw error;
}
