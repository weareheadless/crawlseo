import { loadEnvConfig } from "@next/env";
loadEnvConfig(process.cwd());
import { db } from "../lib/db";
import { prepareOpportunityWithAgent } from "../lib/agent-tasks/opportunity-task";
const SITE="cmulsoosk000uoyqfntc58hx5", OPPORTUNITY="cmw85ld6j0013oyhbztanf02c", TASK="cmwfb5c490001oy40bjnlzfaq", ACTION="cmwfb5c4t0003oy40hvpzjcad";
(async()=>{
  const tasks=await db.agentTask.findMany({where:{actionId:ACTION},select:{id:true,draftId:true}});
  for(const t of tasks){await db.agentTaskMessage.deleteMany({where:{taskId:t.id}});await db.agentTaskArtifact.deleteMany({where:{taskId:t.id}});await db.agentTask.delete({where:{id:t.id}});if(t.draftId)await db.contentDraft.deleteMany({where:{id:t.draftId}});}
  const f=await db.task.findUniqueOrThrow({where:{id:TASK},select:{plan:true}});
  const plan={...(f.plan as Record<string,unknown>)};delete plan.agentTaskId;
  await db.task.update({where:{id:TASK},data:{plan:plan as never,status:"todo"}});
  const a=await db.researchAction.update({where:{id:ACTION},data:{revision:{increment:1},status:"APPROVED",preparationStatus:"QUEUED"},select:{revision:true}});
  const prepared=await prepareOpportunityWithAgent(OPPORTUNITY,SITE);
  console.log(JSON.stringify({removed:tasks.map(t=>t.id),revision:a.revision,prepared},null,1));
  await db.$disconnect();
})().catch(async e=>{console.error(e);await db.$disconnect();process.exit(1);});
