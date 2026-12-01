# Hosting provider routing

Follow the operator's AWS-first hosting policy and approved pilot exceptions.
Railway is the secondary option where the operator permits it. Reuse authorized
capacity and credits before adding recurring cost. Keep client resources separate.
Follow the operator's private deployment policy for application ownership,
account routing, pilot assignments and named hosting exceptions.

Keep existing deployments on their current provider through any authorized
cutover. A committed manifest establishes the intended configuration. Verify the
deployed revision and public behavior before recording a move.

## Select the workload lane

| Workload | Direction |
| --- | --- |
| Public static site | Cloudflare DNS and static delivery for eligible sites. Use edge controls appropriate to the workload. Add Workers or R2 for a demonstrated need. |
| Nonproduction container and worker workload | Pilot ECS on an existing warm EC2 host with an app-specific task role and durable mounts. |
| Intermittent nonproduction container API | Pilot Cloud Run with zero minimum instances and an app-specific Neon Postgres project. |
| Production or sensitive application | Preserve the existing deployment boundary, release process and recovery targets. Use dedicated compute or a managed isolation boundary where stronger isolation is required. |
| Local or offline product | Preserve the local workflow and host only the capabilities that need server access. |
| Coding sandbox, build or test | Prefer E2B for supported work and use Daytona when a required capability is unavailable on E2B. Keep persistent hosting in its approved lane. |

Build application images off the shared host. Keep included GitHub Actions
capacity where economical and consider [CodeBuild](codebuild-pr-ci.md) for
AWS-local image builds. Keep untrusted PR work isolated from deploy credentials
and application hosts.

## Compare the nonproduction pilots

Run both pilots before setting an experiment hosting default or increasing fixed
capacity. Under representative use, record idle and active charges, cold API and
database latency, queue progress, host memory and CPU headroom where applicable,
and the time to restore and complete a representative workflow. Include data
transfer, logs and build artifacts in the cost comparison. Evaluate finite jobs
separately from workers that need a continuously running process.

## Prove and operate the ECS pilot

Start with one workload. Use a narrow workload task role, a minimal host role,
and blocked access to host instance credentials from application containers.
Treat containers on a shared EC2 host as sharing a security and failure boundary.
Keep database ports private and prove the intended ingress and outbound route.
Mount encrypted persistent data explicitly and account for where stateful tasks
can be replaced. Verify task-role scope, data persistence through task
replacement, off-host backup restoration and a representative public workflow.

## Prove the managed pilot

Keep the API stateless with a separate Neon project, pooled runtime connections,
and a direct migration connection. Put application objects in private app-scoped
storage where required. Exercise cold starts, representative import and search,
current provider callbacks and restore into a clean target.

## Verify data and rollback

Use separate application databases and credentials, release artifacts, object
storage and backup sets. Rebuild synthetic-only datasets from migrations and
repeatable seeds. For retained data, test backup and restoration, verify target
extensions and object semantics, reconcile data and keep a single writer during
cutover. Test rollback before moving public traffic.

## Verify cutover and retire dependencies

Confirm the exact deployed revision, data and restore, domain and certificate
routing, genuine sign-in and permission paths where applicable, jobs and
callbacks, and a representative user workflow. Keep deployed Clerk and other
product integrations active during hosting-only moves. Run identity replacement
and retirement separately under the [authentication migration runbook](clerk-auth.md).
Record actual operating usage and cost before attributing savings.

Before retiring resources, check applications, databases, persistent files and
buckets, private runners, webhooks, scheduled jobs, provider fallbacks and domain
routing. Keep the source recovery path available through the approved recovery
window. Retire only the authorized resource IDs after checking dependencies and
proving restoration of retained data. Keep clients and unrelated workloads out of scope.

## Temporary execution capacity

Use disposable isolated environments. Choose capacity based on time to verified
results, including startup, caches, tool fit, transfer and incremental cost.
Keep device or signed-in profile work on the appropriate host. Pin the source
revision, configuration and synthetic fixtures, and isolate writable files,
databases and test resources. Split long captures or renders into recoverable
units and export verified artifacts and logs before cleaning up task compute.
Temporary execution capacity follows the operator's compute and spending policy.
