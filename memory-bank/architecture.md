# Architecture

Follow one site through the scheduled path. See [STATE](../docs/STATE.md#jobs-and-the-site-cycle)
for cadence and job kinds.

1. [Site cycle](../lib/jobs/site-cycle.ts) queues work by site and period.
   The worker claims jobs. [Bundle eligibility](../lib/jobs/bundle-eligibility.ts)
   checks ownership and the applicable research policy window.
2. [Research runner](../lib/research/runner.ts) plans, collects and synthesizes.
   [Dispatch authority](../lib/research/dispatch-authority.ts) checks the job
   and attempt. [Persistence](../lib/research/service.ts) keeps run-local
   observations separate from shared URL identity.
3. [Pipeline](../lib/research/pipeline.ts) uses the job map for eligibility.
   [Monthly bundle](../lib/research/monthly-bundle.ts) records acquisition
   and reuse. [Collection](../lib/dataforseo/collection.ts) reserves and
   settles provider costs through the [connector service](../lib/connectors/service.ts).
4. A complete receipt identifies the evidence revision for remapping and
   detector refresh. [Capability ownership](../docs/architecture/opportunity-capability-ownership.md)
   determines which producer supplies each opportunity type.
5. [Platform contract](../docs/site-agent-connector-contract.md) connects
   review and owner decisions to execution. [Wix delivery](../docs/wix-delivery.md)
   requires approved work and live verification. [Monthly review](../lib/reports/monthly-review-run.ts)
   runs independently for the previous month.

Storage: [Prisma schema](../prisma/schema.prisma). Deployment and worker
identity: [release instructions](../deploy/README.md).
