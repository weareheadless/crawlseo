import { formatBrandscript } from "@/lib/projects/business-knowledge-facts";

export function profileValue(value: unknown): string {
  if (value == null || value === "") return "Not recorded";
  if (Array.isArray(value)) return value.length ? value.map(String).join(", ") : "Not recorded";
  if (typeof value === "object") {
    if (!Object.keys(value).length) return "Not recorded";
    const brandscript = formatBrandscript(value, { multiline: true });
    return brandscript ?? JSON.stringify(value);
  }
  return String(value);
}
export function confirmationStatus(status: string): "confirmed" | "unconfirmed" {
  return ["owner_confirmed", "admin_confirmed", "verified"].includes(status) ? "confirmed" : "unconfirmed";
}
