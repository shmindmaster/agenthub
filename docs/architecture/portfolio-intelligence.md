# Portfolio intelligence direction

This is a proposed direction for research-enabled commercial and product work.
Each product's repository instructions, acceptance criteria and release
decisions govern its execution. Verify current code and production state before
presenting an integration as implemented or deployed.

AgentHub provides development-time access to Exa, Parallel and Tavily through
their supported native integrations. Production workflows use their own
authorized server-side provider connections and product-specific controls.

## Commercial research

Start with one product's lead pipeline. Discover and verify public business
identities, deduplicate against the pipeline, and record source evidence,
unknown fields, product fit, owner and outreach state. Keep proposed messages
reviewable and measure cost per usable lead. Confirm the appropriate legal
entity, account and data permissions independently for each product.

Reuse research methods for marketing and customer preparation. Ground public
product claims in verified release evidence and distinguish proposed,
implemented, tested and deployed capabilities.

## Product opportunities

These are candidates for evaluation within existing product priorities. Typical
research uses are public policy or regulation change review, official guidance
and form updates, sponsor and portfolio-company briefs, jurisdiction source
updates, and community resource discovery. Where a product already has a source
registry and review workflow, reuse it and assess provider changes against the
current product implementation and approved source access. Product-specific
data, approval, legal and clinical requirements remain with the product team.

## Shared production capability

Start with reusable contracts and a small server-side client library for the
first validated workflow. Add a deployed API or worker only when two distinct
workflows demonstrate a need for shared scheduling, monitoring or job
operations. Use durable job identity, progress, bounded retries, provider
references, usage, cost and failure state when lengthy processing requires it.
Keep source and fact records portable across providers.
Applications retain their customer data, permissions, business rules and
decisions.

Evidence records should carry source identity and URL, publisher,
jurisdiction, publication and effective dates, retrieval time, content version
or hash, supporting passage, provider and job, extracted facts, conflicts,
verification state, reviewer, decision and tenant scope. Apply appropriate
retention and deletion rules. Treat retrieved pages as untrusted data.

Before production use, demonstrate isolation across application, tenant and
environment, including negative authorization tests. Test retries,
deduplication, job recovery, observability and product review flows. Use the
portfolio's durable storage, backup and recovery standard. Establish relevant
agreements and permissions before sending sensitive data to a provider.

## Evaluation and monitoring

Benchmark engineering research and run one entity-discovery pilot first.
Compare providers on representative work before making routing decisions.
Use 30–50 engineering questions, 50–100 independently verified entities and
a controlled set of historical changes. Record factual and citation accuracy,
coverage, latency and cost, plus entity-field accuracy, missed changes and
false alerts. Record unavailable or unauthorized provider capabilities
separately from failed evaluations.

After a use case proves valuable, consider bounded monitoring for event or
structured snapshot changes. Record the old and new evidence, source date,
effective date where known, affected product, uncertainty and review status.
A reviewed change may create a proposed follow-up in the relevant product's
existing workflow. Establish provider account, budget and monitoring cadence
for that use case.

## Sources

- [Exa documentation](https://docs.exa.ai)
- [Parallel documentation](https://docs.parallel.ai)
- [Tavily documentation](https://docs.tavily.com)
- [Portfolio product standard](../../packages/product/references/portfolio-standard.md)
