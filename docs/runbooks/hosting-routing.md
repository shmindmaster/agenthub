# Hosting provider routing

Use the approved AWS account for new application hosting, with Railway as the
secondary option where the operator permits it. Reuse authorized capacity and
credits before adding recurring cost. Keep client resources separate. Follow the
operator's private deployment policy for application ownership, account routing,
current rollout scope and named hosting exceptions.

Keep existing deployments on their current provider through any authorized
cutover. A committed manifest establishes the intended configuration. Verify the
deployed revision and public behavior before recording a move.

## Select the workload lane

| Workload | Direction |
| --- | --- |
| Public static site | Cloudflare DNS and static delivery for eligible sites. Use edge controls appropriate to the workload. Add Workers or R2 for a demonstrated need. |
| Light nonproduction application | Pilot an ECS service on an existing suitable EC2 host with its own workload task role and persistent mounts. Measure memory, CPU and queue age under load before colocating additional applications or resizing. |
| Production or sensitive application | Preserve the existing deployment boundary, release process and recovery targets. Use dedicated compute or a managed isolation boundary where stronger isolation is required. |
| Local or offline product | Preserve the local workflow and host only the capabilities that need server access. |
| Coding sandbox, build or test | Prefer E2B for supported work and use Daytona when a required capability is unavailable on E2B. Keep persistent hosting in its approved lane. |

Build application images off the shared host. Keep included GitHub Actions
capacity where economical and consider [CodeBuild](codebuild-pr-ci.md) for
AWS-local image builds. Keep untrusted PR work isolated from deploy credentials
and application hosts.

## Prove and operate the ECS pilot

Start with one workload. Use a narrow workload task role, a minimal host role,
and blocked access to host instance credentials from application containers.
Treat containers on a shared EC2 host as sharing a security and failure boundary.
Keep database ports private and prove the intended ingress and outbound route.
Mount encrypted persistent data explicitly and account for where stateful tasks
can be replaced. Verify task-role scope, data persistence through task
replacement, off-host backup restoration and a representative public workflow.

Use separate application databases and credentials, release artifacts, object
storage and backup sets. Rebuild synthetic-only datasets from migrations and
repeatable seeds. For retained data, test backup and restoration, verify target
extensions and object semantics, reconcile data and keep a single writer during
cutover. Test rollback before moving public traffic.

## Verify cutover and retire dependencies

Confirm the exact deployed revision, data and restore, domain and certificate
routing, genuine sign-in and permission paths where applicable, jobs and
callbacks, and a representative user workflow. Keep deployed identity and
required product integrations until replacements pass their own acceptance.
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
