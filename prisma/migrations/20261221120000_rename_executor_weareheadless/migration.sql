-- The external executor for every site is the weareheadless platform.
--
-- The executor value stored on bindings and on transfer history was the old
-- product label `helloada`. Rename it there, rename every service principal
-- that still carries the old `helloada-` prefix, and rename the runtime
-- credential idempotency key prefix. This applies to every tenant identically:
-- no tenant list and no per-tenant step.
--
-- Production already has the removed legacy paths deleted, but rows written by
-- them can still carry the old prefix; a generic prefix rename covers them
-- without restoring any removed path. Each update skips a row whose target
-- name/key already exists, so the migration is safe when a tenant is already
-- partly or wholly renamed and cannot collide on the unique keys.

UPDATE "ConnectorBinding"
SET "executor" = 'weareheadless'
WHERE "executor" = 'helloada';

UPDATE "ConnectorBindingTransfer"
SET "fromExecutor" = 'weareheadless'
WHERE "fromExecutor" = 'helloada';

UPDATE "ConnectorBindingTransfer"
SET "toExecutor" = 'weareheadless'
WHERE "toExecutor" = 'helloada';

UPDATE "ServicePrincipal" AS principal
SET "name" = 'weareheadless-' || substring(principal."name" FROM length('helloada-') + 1)
WHERE principal."name" LIKE 'helloada-%'
  AND NOT EXISTS (
    SELECT 1 FROM "ServicePrincipal" AS existing
    WHERE existing."projectId" = principal."projectId"
      AND existing."name" = 'weareheadless-' || substring(principal."name" FROM length('helloada-') + 1)
  );

UPDATE "ServiceCredential" AS credential
SET "issuanceIdempotencyKey" = 'weareheadless-runtime:' || substring(credential."issuanceIdempotencyKey" FROM length('helloada-runtime:') + 1)
WHERE credential."issuanceIdempotencyKey" LIKE 'helloada-runtime:%'
  AND NOT EXISTS (
    SELECT 1 FROM "ServiceCredential" AS existing
    WHERE existing."issuanceIdempotencyKey" = 'weareheadless-runtime:' || substring(credential."issuanceIdempotencyKey" FROM length('helloada-runtime:') + 1)
  );
