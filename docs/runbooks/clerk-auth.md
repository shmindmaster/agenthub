# Google-first AWS authentication and Clerk retirement

Maintainer policy: personal portfolio applications use AWS authentication
with Google sign-in first. Amazon Cognito user pools are the default candidate;
Microsoft account sign-in follows where supported. This is migration policy, not
proof that any application has migrated. Keep deployed Clerk active during
hosting-only moves. Pilot Cognito Essentials with Google sign-in in a low-risk
experimental application with an existing OIDC boundary, then retire Clerk
app by app after deployed acceptance and the retirement checks below.
Production and client systems follow their own release and acceptance requirements.

Authentication proves identity. Each application backend continues to enforce
organization membership, roles, tenant membership, ownership, financial approval,
resource and storage permissions. A Google account or identity-provider group
alone does not grant access to a tenant, row, citation or export.

## Migration and retirement gates

1. Inventory the deployed revision, Clerk application and instances, user identity
   references, organization/role mappings, invitations, webhooks and SDK consumers.
   Preserve current sign-in until its replacement passes deployed acceptance.
2. Confirm the owning AWS account, applicable credits and feature-plan cost before
   provisioning. Use a user pool for application sign-in; do not add an identity
   pool unless clients actually need temporary AWS credentials. Preserve product
   identity and tenant boundaries rather than sharing a pool by default.
3. Register an authorized Google OAuth client with the exact Cognito callback URI.
   Keep its secret in approved runtime secret references, never source or browser
   code. Use authorization code with PKCE, state and nonce validation, exact return
   URLs and least-privilege scopes. Public browser/mobile clients have no secret.
   Do not create or rotate credentials without the required authorization.
4. Map the verified issuer and subject to the existing internal user and preserve
   memberships, roles and data ownership. Do not silently link accounts by matching
   email alone. Reject ambiguous links; require a trusted, verified linking flow.
   Treat database migrations as explicit product work, not incidental auth setup.
5. Prove normal Google sign-in and cancellation, reload, account switching, token
   expiry, logout/revocation, provider failure and the acceptance matrix below on
   the exact deployed revision. Expired, wrong-issuer/audience and unaffiliated
   sessions fail closed. Never enable a demo-auth fallback in production.
6. After cutover passes, remove Clerk runtime/test SDK dependencies, imports,
   middleware, callbacks, webhook consumers and obsolete configuration references.
   Verify the build, dependency graph and deployed sessions no longer need Clerk;
   retain rollback capability until that evidence is complete. Add Microsoft
   federation later with separate provider and account-linking acceptance.
7. Present the exact Clerk application IDs, instance mappings, acceptance evidence
   and data/rollback consequences for maintainer confirmation before deletion. Do not
   delete a shared, retired or unmapped application based on its display name.
   Read back retirement and remove the approved obsolete secret references only
   after the deletion and credential-change gates are satisfied.

Reference: [Google federation](https://docs.aws.amazon.com/cognito/latest/developerguide/cognito-user-pools-social-idp-google.html)
and [authorization code with PKCE](https://docs.aws.amazon.com/cognito/latest/developerguide/using-pkce-in-authorization-code.html).

## Legacy Clerk tooling for migration and retirement

The instructions below describe existing Clerk tooling, not approval to adopt
Clerk in another application. Use it only for authorized inventory, migration,
acceptance of the existing path and retirement while the replacement is proven.

Use [Clerk's official plugin](https://github.com/clerk/skills), which now bundles
20 skills and the [hosted MCP](https://clerk.com/docs/guides/ai/mcp/clerk-mcp-server)
at `https://mcp.clerk.com/mcp`. Do not restore `clerk@agenthub`, vendor these
skills into this marketplace, or build another Clerk backend. The old Codex
`clerk-skills@clerk` has been replaced by `clerk@clerk`; remove the old plugin
only after verifying that exact retired installation exists.

Run `python scripts/Install-ClerkFleet.py` only for a read-only plan or use
`--audit` for existing installations. Installation with `--apply` or a targeted
`--host <id>` repair requires separately authorized legacy-maintenance scope;
it is not part of the new authentication rollout. The existing script uses
official native marketplaces on Claude, Codex, Copilot, Factory and
Devin; Grok and Antigravity install the official upstream checkout. Cursor
loads a real local plugin folder. Cline CLI loads the official plugin through
its package loader; its separate extension needs its documented direct entry.
Amp gets a runtime registration adapter pointing at upstream skills, with the
remote MCP attached only to the routing skill. OpenCode and Warp get
host-local upstream skills and a direct remote entry; VS Code Insiders uses the
Copilot plugin catalog and its own MCP configuration. Desktop/CLI aliases share
their primary host configuration. Nothing is copied into `~/.agents/skills`.

Use `--audit` for independent filesystem readback: all 20 official skill texts
must match the upstream checkout (allowing platform line ending normalization)
and each host's Clerk entry must name the exact official URL. This verifies
configuration, not host loading or OAuth. Preserve the output privately.

The upstream checkout and timestamped commit receipt live under
`%LOCALAPPDATA%/AgentHub/clerk`, outside Git. The installer never starts a coding
session or signs in. A completed installation means files/host management
commands succeeded, not that a fresh host session discovered tools, that OAuth
finished, or that a licensed host can execute. Restart/reload
each affected host and verify its skill list and MCP tool discovery before
claiming parity. Keep remote servers off by default where the host supports
it, using the host switches documented in the operator overlay's plugin deployment runbook. Do not
erase OAuth state to repair a disabled server.

The official [CLI](https://github.com/clerk/cli) is the `clerk` executable
(npm package `clerk`, not `@clerk/cli`). Check `clerk --version` and command
`--help` first. Account/platform login uses the workstation's OS keychain and
browser callback. Existing authorized instance BAPI work can instead use an
approved `CLERK_SECRET_KEY` resolved from 1Password into the child process's
memory-only environment; account OAuth is not a prerequisite for that route.
Keep either transport on the workstation, never transfer credentials into a cloud test sandbox.
`clerk mcp` manages the hosted server; `clerk init` can create a development
application and write local keys, so it is not an audit command for an existing
application. MCP OAuth is a separate host grant; account tools can mutate live
applications. Grant only the permissions needed for the authorized task.
[clerk/mcp-tools](https://github.com/clerk/mcp-tools) is an OAuth integration
library, not an alternative hosted-server launcher. Use the official versioned
[OpenAPI specifications](https://github.com/clerk/openapi-specs) for exact FAPI
and BAPI request contracts.

### Codex on-demand activation and connection checks

Codex CLI 0.166 resolves the installed plugin server by the plain name `clerk`:
use `codex mcp login clerk --no-browser` for management-only OAuth. Complete
consent only for the authorized workspace and permissions; do not print tokens
or raw callback URLs. This does not start a model session.

For an authorized task, temporarily set the existing
`[plugins."clerk@clerk".mcp_servers.clerk]` `enabled` field to `true`, preserving
all other settings and grants. Restore its previous value afterward. In this
version, `-c` for that nested plugin setting did not activate the server. Do not
create a duplicate top-level MCP entry as a workaround. `codex mcp list --json`
reports `o_auth` while enabled; a disabled server can report `unsupported`
despite a completed OAuth grant.

For a real connection check without a model or thread, the official app-server
protocol supports `mcpServerStatus/list` with `serverName: "clerk"` and
`detail: "toolsAndAuthOnly"`. Filter to that server rather than discovering
every installed MCP. Verify its live tool inventory and `authStatus: "oAuth"`,
then stop the owned management process and restore the default off setting.
This proves authenticated discovery, not invocation of every tool, application
role acceptance or OAuth on another host.

### Other hosts: native management and isolated discovery

Use management commands without starting a model conversation. Claude's installed
official plugin resolves as `plugin:clerk:clerk`: run
`claude mcp login plugin:clerk:clerk --no-browser`, then
`claude mcp get plugin:clerk:clerk` and require `Connected`. Devin resolves the
official plugin as `clerk`: `devin mcp login clerk` completes its own OAuth;
`devin mcp get clerk` confirms configuration but does not prove live tool discovery.
Each grant belongs to that host; do not copy a token from Codex or another host.

Cursor CLI does not discover the IDE's installed plugin server in the tested
version. `python scripts/Prepare-ClerkManagement.py --host cursor --apply`
prepares a private, on-demand management directory under
`%LOCALAPPDATA%/AgentHub/clerk/management/cursor`, preserving the IDE plugin and
global settings. From that directory run `cursor-agent mcp enable clerk`, then
`cursor-agent mcp login clerk`, complete the consent in a browser already signed
in to the Clerk dashboard, and re-run the login command so it exchanges the code
it just received.

Do not accept `cursor-agent mcp list-tools clerk` as evidence. Measured 2026-11-05:
it returned all 29 Clerk tools and `cursor-agent mcp list` reported `clerk: ready`
while `mcp login` still printed `MCP 'clerk' requires authentication` and no token
existed. Both read the tool list the server advertises before any grant. The proof
is `~/.cursor/projects/<escaped-cwd>/mcp-auth.json` gaining a `clerk.tokens` entry
whose decoded `exp` is still in the future, together with a refresh token, and
`mcp login` no longer asking for authentication. Decode the expiry only; never
print a token. That grant belongs to the isolated directory: the IDE plugin keeps
a separate entry, `clientInfo` with no tokens, so verify it independently before
claiming IDE parity. Disable the isolated server again after an authorized task if
it is no longer needed. The preparation helper neither logs in nor accesses
credential stores.

Host commands and OAuth support change. Check installed `--help` and current
vendor documentation before using a route, and try every route the host offers
before recording that host as blocked. Amp's local `mcp oauth login` does require
a registered client ID, and an arbitrary ID or another host's client identity is
not a repair; Amp's first-party `mcp remote` route does not. Measured 2026-11-05:
`amp mcp remote list --personal` reports Clerk `enabled, oauth, connected` and
`amp mcp remote check Clerk --personal` returns `ok, Clerk MCP Server 0.0.0,
29 tools`. An earlier record here called Amp blocked after testing only the local
route. Factory's unfiltered `mcp auth` can authenticate every configured server:
isolate Clerk using supported management configuration rather than granting
unrelated integrations. An installed plugin, a configuration readback, a pre-auth
tool list, a successful OAuth callback, a stored token and an IDE's authenticated
runtime remain separate evidence stages.

### Immediate application-session revocation

JWT signature/expiry validation alone can accept an already issued token until
its short expiry after provider logout or revocation. Preserve each product's
revocation contract during migration. If immediate denial is required, enforce
current session/revocation state before serving protected resources. Do not assume
Cognito JWKS validation provides online session introspection; use an explicit
application-owned revocation/session-version check when the provider cannot
supply the required signal, or block cutover. Bind the decision to the verified
issuer, subject and session/token identity. Bound actual network requests, reject
redirects and fail closed on errors. Do not reuse a positive session state across
requests if immediate revocation is the contract. Record the request volume and
availability dependency. Test the same unexpired token before and immediately
after revoking only the harness-created session, then separately test refresh
denial, role removal, organization membership removal and resource isolation.
A mocked provider response is a regression test, not deployed proof.

## Acceptance matrix

Which applications can pass this matrix today, and what each one is missing, is
recorded in the gitignored `overlays/personal/guidance/clerk-acceptance.md`. That
inventory names where authorization is not yet enforced server-side, so it does not
belong in a public repository; only the contract below does.

For each deployed application/revision record the exact URL, source SHA,
synthetic tenant, real user subject, app role, timestamp and result. Keep raw
credentials and session material private; resolve approved 1Password references
only at runtime. Never put tokens, passwords, OTPs or authenticated storage
state in Git, chat, screenshots or shared artifacts.

| Layer | Required evidence |
| --- | --- |
| Genuine sign-in | Fresh browser context through the deployed application's normal Google/Cognito flow, with required provider challenges; backend verifies the resulting normal user session. Reload and sign out/revocation behave correctly. Test an existing Clerk session separately only when proving migration preservation. |
| Role mapping | Separate real admin, editor/CFO and viewer sessions; verify app role and tenant membership from backend readback. Also test pending, revoked and unaffiliated users. |
| Denial | Unauthenticated requests fail; viewer mutations fail; another tenant and guessed resource IDs fail. Check both UI and direct backend calls using each user's actual session. |
| Data boundaries | List/detail/search, source citations, attachments, generated reports, export job creation/status/download and retained publication URLs enforce the same tenant/resource rules. Never infer authorization from a hidden button or unguessable URL. |
| Changed authority | Revoke membership/permission and verify access ends; switch organizations without retaining previous tenant data. Signed URLs and cached/retained artifacts follow the product's explicit policy. |
| Workflow integrity | Verify human review/signoff and stale-source rejection, immutable retained publications, fresh review and replacement version where the product supports them. No admin impersonation as a normal-role substitute. |

Validate JWT signature, issuer, expiry, expected token type and applicable
client/audience constraints server-side with a maintained verifier for the chosen
provider. Derive the active tenant and permissions from verified application
membership; never trust a body/header tenant ID alone. Existing Clerk custom
permissions and organization roles must map to explicit application-owned
permissions before Clerk is removed. Keep domain/resource enforcement in the
backend; Google sign-in does not replace it.

Official testing tokens, mocked JWTs, development test emails/OTPs and auth
bypass are useful isolated development checks. Label them as such. They do not
establish deployed normal-role acceptance. BAPI user provisioning, sign-in
tickets or impersonation likewise do not establish genuine UI sign-in.

If a synthetic inbox cannot receive the real challenge, record the exact
blocker. Never invent an inbox code, enable production test mode, or globally
disable Device Trust/MFA. An explicitly authorized exception for one exact
synthetic QA user, such as `bypass_client_trust`, must be scoped and recorded;
it is not production challenge coverage. Check whether the deployed sign-in UI
actually offers password entry: existing verified users with passwords do not
prove that the instance's password sign-up/sign-in settings expose that flow.
Changes to instance-wide authentication settings need their own authorized
scope and before/after readback.

Report each stage separately: installed/configured, fresh-session discovery,
OAuth authenticated, development harness passed, genuine UI/backend role
acceptance passed, deployed revision verified. Any unperformed stage remains
blocked or unverified, with the concrete next action.

## Cursor companion rule

The registry owns the dedicated Cursor rule destination; the Clerk installer
renders only the following bounded policy block. Existing user rules are
preserved. [Cursor documents user rule files in `~/.cursor/rules`](https://prod.cursor.com/help/customization/rules).
This establishes a documented IDE destination, not fresh-session discovery or
CLI global-rule loading. Warp global rules require its separate Warp Drive UI;
the installer does not launch Warp or claim that policy has been activated there.

<!-- clerk-companion:start -->
Use AWS authentication with Google sign-in first for personal portfolio
applications; Amazon Cognito user pools are the default candidate. Microsoft
account sign-in follows where supported; client systems remain separate.
Use existing official Clerk tooling only for migration and retirement, not new
adoption. Preserve identities, memberships and roles through deployed acceptance
before removing Clerk dependencies; require maintainer confirmation of the exact
application ID before deletion. Enforce tenant membership, app roles, resource
ownership and domain rules on the backend; identity-provider membership alone
does not authorize resources.

For auth changes, verify genuine deployed UI sign-in and direct backend access
with separate real admin, editor/CFO and viewer sessions. Test denied anonymous,
revoked and cross-tenant access, including citations, attachments and exports.
Mocked JWTs, dev testing tokens and impersonation do not prove real user access.
Resolve approved 1Password references only at runtime; never print credentials,
invent inbox codes or globally weaken MFA/Device Trust for QA. Report host
installation, discovery, OAuth and actual role acceptance as separate stages.

Read the full acceptance contract at https://github.com/shmindmaster/agenthub/blob/main/docs/runbooks/clerk-auth.md.
<!-- clerk-companion:end -->

Kilo and MiMo Code get the official Clerk skills in their native skill roots
(`~/.kilocode/skills`, `~/.mimocode/skills`) and no Clerk server, because
`activationPolicy.pluginOnly` permits no direct MCP entry on either host. The audit
accepts a missing remote only for these two hosts and still requires their skills.
`BLOCKED` in scripts/Install-ClerkFleet.py stays as the place to record a host with
no approved route. No host is recorded there at present; Kiro was removed when it was
retired on 2026-11-17.
Warp and MiMo Code were retired on 2026-11-19 (`inactiveAgents`), and `scripts/Install-ClerkFleet.py` now reads `inactiveAgents` from `registry/agents.json`: a plain `--apply` skips every inactive host and prints the reason to stderr, and naming one with `--host` is refused before anything runs. MiMo Code stays in `SKILLS_ONLY` as a dormant mapping.
