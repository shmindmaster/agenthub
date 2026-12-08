# Architecture checklist

Use this when an audit, design or verification touches architecture, persistence, background work, email or product claims. The repository's own `AGENTS.md`, docs and tests win over anything here. Establish what is deployed from deployed evidence before judging it.

## Contents

- [Production readiness](#production-readiness)
- [Clients, APIs and workers](#clients-apis-and-workers)
- [Persistent storage](#persistent-storage)
- [Search, retrieval and caching](#search-retrieval-and-caching)
- [Static sites](#static-sites)
- [Transactional email](#transactional-email)
- [Claims versus implementation](#claims-versus-implementation)
- [Provider and hosting changes](#provider-and-hosting-changes)

## Production readiness

- Record three things separately: the intended architecture, what is implemented, and demo fixtures. A feature shown with synthetic data does not make the product a prototype, and a prototype does not become production by being described that way.
- A production-grade product has persistent data models, authentication, authorisation and tenant isolation, complete workflows rather than simulations, background processing where needed, monitoring, backups and a recovery path.
- Demos, tests and training use dedicated tenants with realistic synthetic data, never real customer data.

## Clients, APIs and workers

- Every product with a UI has a responsive web app with sound UX, accessibility and performance.
- Build native mobile apps only where real workflows need them (device features, offline use, notifications, field work). Otherwise prefer responsive web or a PWA.
- Business logic, authentication, authorisation, persistence and integrations live in backend services that web and mobile share.
- Run scheduled tasks, document processing, AI inference, ingestion, notifications and retries outside the request path. Choose service boundaries from real operational needs.

## Persistent storage

- Authoritative data lives in a durable, managed or properly operated database and object storage, never in containers, ephemeral filesystems or sandbox storage.
- Provide migrations, backups with tested restores, tenant-scoped access control, integrity and concurrency safeguards, and separate production, staging, development and demo data.
- Prefer a relational database for transactional workloads unless another has a justified advantage.

## Search, retrieval and caching

- Add retrieval only for a real retrieval need; keep it permission-aware and tenant-isolated. Prefer vectors in the existing relational database until scale or quality justifies a dedicated store.
- Do not add a dedicated cache or key-value store by default. Add one in response to measured need such as shared caching, rate limiting or coordination.

## Static sites

Marketing and public information pages are pre-rendered and served from a CDN. Dynamic features, authenticated workflows and sensitive operations stay in the application and its backend.

## Transactional email

- Choose the provider by compliance need. Email carrying regulated data (for example protected health information) needs a provider that signs the required agreement, such as a HIPAA BAA.
- Keep API keys in a secret store, configure SPF, DKIM and DMARC, monitor delivery, and handle bounces and complaints.
- Never delete or reconfigure an active sending domain without checking its dependencies and getting its owner's approval.

## Claims versus implementation

Check the repository, specifications, deployment configuration and public descriptions for: demo-only assumptions, missing production persistence, ephemeral storage holding authoritative data, incomplete API or worker architecture, avoidable always-on servers, missing or misconfigured email, and gaps between documented claims and the implementation. Prove each claim against the implementation, and never report demo fixtures as production behaviour. Fix production blockers and material product gaps before cosmetic standardisation, and do not rebuild working systems without a reason.

## Provider and hosting changes

Treat a pilot and a cutover as separate scopes. Compare the current and candidate provider on the same representative workflows: cost, latency, reliability, security and restore time. Keep the current provider and its recovery path until the replacement passes acceptance on the deployed candidate. Give each app its own release, workload identity, private data, backup set and rollback path.
