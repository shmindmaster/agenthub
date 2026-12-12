# Portfolio product and architecture standard

Priority: enablement, features, functionality, speed. Ship the working capability; security and privacy are built-in engineering defaults, never a reason to stop or defer shipping.

Applies to current and future portfolio products. Use the product's `AGENTS.md`, docs and tests for its requirements and the operator's private policy for ownership, approved providers and workload routing. Establish current deployment from deployed evidence and apply the architecture guidance below when planning new work.

## Contents

- [Production-grade products](#1-production-grade-products)
- [Web, mobile, API and workers](#2-web-mobile-api-and-workers)
- [Persistent storage](#3-persistent-storage)
- [RAG, semantic search and vectors](#4-rag-semantic-search-and-vectors)
- [Caching and Valkey](#5-caching-and-valkey)
- [Marketing sites](#6-marketing-sites-are-static)
- [Transactional email](#7-transactional-email)
- [Shared patterns](#8-shared-patterns-not-shared-complexity)
- [Audit and remediation](#9-audit-and-remediation)
- [Governing principle](#10-governing-principle)
- [Hosting and provider evolution](#11-hosting-and-provider-evolution)
- [GitHub repository portfolio ceiling](#12-github-repository-portfolio-ceiling)

## 1. Production-grade products

Design products for real customers, real workflows and persistent customer data. Size and isolate infrastructure according to the deployment stage. Lightweight experiments can use synthetic data and modest shared compute. Production deployments keep their own data, security, release and recovery controls.

- Remove wording, docs and assumptions that wrongly call a product synthetic-only, demo-only, a prototype, a mock or a temporary showcase. Where such a description is still true for a product or feature, keep it until the work is actually done.
- Ship working features fast. Record three things separately as you go: the intended architecture, what is implemented, and demo fixtures.
- A feature shown with synthetic data does not make the product a prototype.

Every applicable product supports real customer organisations and isolated demo tenants; persistent, production-quality data models; secure authentication, authorisation and tenant isolation; complete workflows rather than simulations; reliable APIs, background processing and integrations where needed; production deployment, monitoring, security and recovery; and dedicated demo tenants with realistic synthetic data for demos, testing, training and videos.

## 2. Web, mobile, API and workers

### Hosted application baseline

Apply this baseline to new hosted apps and to every existing app at release review. Use the [lean application example](../../examples/lean-app/README.md) as a starting point. Keep static websites static. Prefer React, Vite and TypeScript delivered through CloudFront from private S3. For server work start with one streaming Lambda API, existing identity, and on-demand DynamoDB. For relational workloads retain SQL or evaluate managed Amplify and PostgreSQL. Preserve a working service until its replacement passes parity, recovery, security and cost checks. Document exceptions and their owners.

Keep Bedrock calls behind the API with task aliases, exact account-scoped model evidence, input and output types, region, limits, dated pricing, usage accounting and explicit fallback policy. Select one retrieval provider per corpus with permission checks and citations. Enable asynchronous workers, speech, live voice, agents, media or memory only for a required workflow. Reuse domain rules across channels. Budget before accepting work, bound tool calls and sessions, propagate cancellation and verify cleanup.

For every release record commit, active route, owner, intended state, recovery point and rollback procedure. Test authenticated and denied paths, billing limits, real enabled model capabilities and source links. Use isolated synthetic fixtures for browser recordings. Verify deployed behavior before publishing evidence. Keep dormant compute off until explicitly reactivated.


- **Web:** every product with a user interface has a responsive web app with strong UX, accessibility and performance.
- **Mobile:** build Android and iOS apps only where real workflows need them (native device features, offline use, notifications, field work). Prefer a cross-platform stack when it gives the best trade-off. A care product used by practitioners and caregivers in the field is an example that needs them. Do not build a mobile app for portfolio consistency; use responsive web or a PWA where that serves users.
- **Backend APIs:** business logic, authentication, authorisation, persistence and integrations live in backend services. Web and mobile share domain logic and APIs instead of duplicating them.
- **Workers:** run scheduled tasks, document processing, AI inference and agent workflows, ingestion and sync, notifications, long-running jobs and integration retries outside the request path. Choose service boundaries from real operational needs; no microservices for their own sake.

## 3. Persistent storage

- Every app with durable state has a designed persistence layer. Never keep authoritative production data in local containers, ephemeral filesystems or sandbox storage.
- Use durable managed (or properly operated) databases and object storage, reachable only by the app's authorised runtime services.
- Provide migrations and schema versioning, backups with retention and tested recovery, tenant-scoped access control, integrity and concurrency safeguards, and separate production, staging, development and demo data.
- Shared infrastructure never means shared unrestricted data: keep application, organisation, tenant and environment isolation strict.
- Prefer PostgreSQL for transactional workloads unless another database has a justified advantage.

## 4. RAG, semantic search and vectors

Only for products with a real retrieval need. Prefer pgvector on the existing PostgreSQL; use a dedicated vector database only when scale, retrieval quality or missing capabilities justify it. Retrieval is permission-aware, tenant-isolated, observable and privacy-compliant.

## 5. Caching and Valkey

Do not add a Redis-compatible store by default. Early products run well on PostgreSQL, good queries and indexes, application-level caching and database-backed jobs. When a dedicated key-value store is actually needed (shared caching, rate limiting, ephemeral coordination), Valkey is the preferred choice. Add infrastructure in response to measured need, not because mature SaaS stacks have it.

## 6. Marketing sites are static

Marketing sites, landing pages and public information pages are pre-rendered static sites on a CDN, optimised for speed, search, accessibility, responsive design and low cost. Dynamic features, authenticated workflows, databases and sensitive operations stay in the application and its backend. No always-on server just to serve marketing content.

## 7. Transactional email

Every applicable product sends reliable transactional email: invitations, authentication messages, notifications and operational mail.

- **Choose the provider by compliance need.** Resend is the default for ordinary transactional email, including for new products choosing a provider. Email that carries protected health information, or other regulated data, must use a provider that signs the required agreement (for PHI, a HIPAA Business Associate Agreement). Resend does not offer a BAA, so a healthcare product that emails patient information to parents or guardians uses a BAA-covered provider. Keep each product on the provider its compliance needs; do not standardise one provider across products that have different obligations.
- **Resend domain capacity** (for products that use Resend): inventory the registered domains and the account's domain allowance; map each domain to its product; check verification, DNS and sending use; find unused, obsolete or duplicate domains; consolidate sender identities on verified domains and subdomains where supported. Never delete or reconfigure an active sending domain without checking its dependencies and getting the owner's approval.
- Amazon SES is a candidate for future AWS workloads after sender-domain, delivery, bounce and complaint handling are verified. Resend remains the default for ordinary transactional email.
- Use a consistent sender-domain naming scheme so each product gets a sender identity without unnecessary domain registrations.
- Keep API keys in secret stores; configure SPF, DKIM and DMARC; monitor delivery; handle bounces and complaints.

## 8. Shared patterns, not shared complexity

Reuse proven patterns for authentication and tenant isolation, API design and validation, database access and migrations, durable jobs, AI orchestration and model integration, object storage, email, logging and observability, testing and CI/CD, security, accessibility and performance. Do not force every product into identical infrastructure, one codebase or a distributed architecture. Choose the simplest architecture that safely supports real customers and can grow.

## 9. Audit and remediation

When auditing a product against this standard, check its repository, Linear project, specifications, deployment configuration and public descriptions for: demo-only assumptions, missing production persistence, ephemeral storage holding authoritative data, incomplete API or worker architecture, missing mobile support where workflows justify it, unnecessary infrastructure or caching, marketing sites running avoidable servers, missing or misconfigured email (including the wrong provider for regulated data), unused Resend domains, inconsistent deployment and security, and gaps between documented claims and the implementation.

Record meaningful remediation as Linear issues with implementation detail, dependencies and testable acceptance criteria. Do not redo finished work or rebuild working systems without a reason. Fix genuine production blockers and material product gaps before cosmetic standardisation.

## 10. Governing principle

We build real, differentiated, production-grade products, not collections of demos. Demo tenants, synthetic data, walkthroughs and videos show real capability. Architecture supports real customers from the start without paying for infrastructure sized for thousands of customers we do not have yet.

Optimise for: production readiness, exceptional UX, durable data, secure architecture, operational simplicity, efficient scaling and product differentiation.

## 11. Hosting and provider evolution

### Hosting and delivery

- Follow the operator's AWS-first hosting policy, approved comparison pilots and existing hosting exceptions. Use Cloudflare for DNS, eligible static delivery and suitable edge controls. Add edge execution or object storage when a measured workload warrants it. Railway is the secondary option where the operator permits it. Keep existing hosting through verified, authorized cutover.
- Compare two nonproduction pilots before setting an experiment hosting default or increasing fixed capacity. Use ECS on an existing warm EC2 host for a container and worker workload. Use a Cloud Run service with zero minimum instances and Neon Postgres for an intermittent container API. Compare actual idle and active costs, cold API and database latency, queue behavior, host headroom, representative workflows and restore time. Evaluate finite jobs separately from continuously running workers.
- Give each app its own release, workload identity, private data, backup set and rollback path. Use durable encrypted mounts where ECS workloads need local persistence. Treat the shared host as one failure and security boundary. Use a dedicated runtime for workloads that need stronger isolation and preserve production's existing release and recovery controls.
- Use E2B for temporary coding sandboxes, builds and tests whenever possible; if E2B cannot, Daytona or AWS (cheaper wins). No local Docker Desktop/WSL. Keep economical GitHub Actions checks, consider CodeBuild for AWS-local image builds, and promote the same image digest. Keep untrusted CI away from persistent product hosts and deployment credentials.
- Preserve offline and local-first workflows and required payment, payer, source API, telephony and other product integrations. Evaluate replacements by the behavior they need to preserve. Keep retained data and the source recovery path available through deployed acceptance, restore and authorized retirement.

### Identity

- Keep deployed Clerk sessions and current backend controls during hosting-only moves. For experimental apps, pilot Cognito Essentials with Google sign-in through a low-risk app's existing OIDC boundary. Then retire Clerk app by app once the replacement passes deployed acceptance and retirement is approved. Changes to production or sensitive apps follow their own release and acceptance process.
- Use authorization code with PKCE and verified issuer and subject mapped to a stable internal user. Keep memberships, roles, tenancy, ownership and resource authorization in the application backend.
- Verify genuine sessions on the deployed candidate, allowed and denied roles, tenant and resource boundaries, invitations and suspension where applicable, account linking, logout and expiry. Preserve required mobile and MFA behavior. Retain the previous provider through application-specific acceptance and approved retirement.

### Models and document processing

- Evaluate Bedrock in an app-local task adapter with workload IAM. Compare against the working provider with representative fixtures, validated structured outputs, citations where applicable, latency, reliability and cost per accepted result. Bound retries, concurrency and usage. Verify the model, endpoint, Region, retention and any fallback before routing live data.
- Scope acceptance separately for generation and tools, search, embeddings, batch and speech. Preserve source attribution, tool argument behavior and durable job reconciliation where applicable. Build a versioned index and re-embed retained source material before switching embedding models. Exercise streaming, interruption and reconnection when evaluating realtime speech.
- Extract embedded document text locally first. Evaluate Textract on scanned pages that need OCR and verify any required form or table extraction. Preserve source bytes, page coordinates, provenance and reviewer corrections. Keep calculations, authorization and other deterministic decisions in application code.
- Keep an existing provider when it supplies required behavior or when the replacement is still being evaluated. Apply product-specific rules for sensitive data. Remove fallback paths and provider resources through the authorized cutover process.

## 12. GitHub repository portfolio ceiling

- Keep **no more than 20** GitHub repositories owned by `shmindmaster`, counting public, private, archived and forked repositories. Twenty is a ceiling; retain fewer when justified.
- Keep standalone repositories for meaningful software with continuing product, operational, reusable engineering or maintained open-source value.
- Remove standalone non-code collections, completed one-time work, redundant projects and low-value experiments after preserving what matters (mirrors/bundles + consolidation into a suitable existing repository).
- Prefer short, lowercase, recognizable names. Prefer consolidation into a suitable existing repository. Do not combine unrelated products or move private code into a public repository.
- Archiving does not reduce the count. Do not hide repositories, change visibility or transfer them merely to disguise noncompliance.
- Create no new repositories while the account is over the limit. Thereafter, check the count and the need for a standalone repository before every creation.
- The authoritative machine-readable roster is `registry/repo-standard.json`. Historical roster entries must not recreate retired repositories.

