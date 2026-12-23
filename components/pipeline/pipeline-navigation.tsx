import Link from "next/link";
import { PIPELINE_STAGES, buildStageUrl, type PipelineStageId } from "@/lib/pipeline/stages";

export function PipelineNavigation({ siteId, currentStage = null }: { siteId: string; currentStage?: PipelineStageId | null }) {
  return (
    <nav aria-label="Site pipeline" className="panel p-3">
      <ol className="flex flex-wrap gap-2" aria-label="Pipeline stages">
        {PIPELINE_STAGES.map((stage, index) => {
          const current = stage.id === currentStage;
          return <li key={stage.id} className="flex items-center gap-2">
            {index > 0 && <span aria-hidden="true" className="text-muted-foreground">›</span>}
            <Link href={buildStageUrl(siteId, stage.id)} aria-current={current ? "step" : undefined}
              className={`rounded-md px-3 py-2 font-heading text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 ${current ? "bg-primary text-primary-foreground" : "text-foreground hover:bg-muted"}`}>
              {stage.label}
            </Link>
          </li>;
        })}
      </ol>
    </nav>
  );
}
