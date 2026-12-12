# Lean hosted application example

This runnable sample is a public, synthetic handbook. It uses one selected excerpt per question. It does not implement semantic search, a login flow, or a production health-data boundary.

## Local checks

Use Node 22.12+ and Python with PyYAML. Run `npm ci`, `npm run build`, `npm test`, and `python -B infra/test_core.py`. The build creates web/dist and the single bundled Lambda entry dist/index.mjs. Preview via `npx vite preview web`. Public visitors can read both policies without sending data or calling an AI model.

## Integrate in a product

1. Keep the product's own identity system. Connect the host's in-memory access token provider to `window.getDemoAccessToken` before React mounts. The issuer must expose /.well-known/jwks.json and issue short-lived RS256 access tokens with sub, exp, aud and the space-delimited demo:ask scope. Never put credentials into Vite environment files or static assets. Keep the read-only view until authenticated integration tests pass.
2. Replace the fixture with one authorized retrieval provider. Validate organization and document access on the server before retrieval. Send only permitted excerpts. Return source IDs and check the links. Separate accounts, roles, tables and keys across trust boundaries.
3. Pin a release ZIP with index.mjs at the root to an immutable private regional S3 key. Review a CloudFormation change set for infra/core.yaml with AppId, CodeBucket, CodeKey, JwtIssuer and JwtAudience. Use a unique stack per application environment. Apply only after checking costs, coverage, rollback and ownership. Upload hashed assets before index.html to AssetsBucket. Use short cache lifetimes for HTML. Invalidate index.html and / on DistributionId. Retain previous assets and ZIP for rollback.
4. AI starts disabled. Map FastModel and ReasoningModel to verified regional ConverseStream IDs and ModelResourceArns to the exact profile and destination models. Set MaxDailyUnits only within the owner's authorized budget. The UTC daily counter charges one unit per fast request and four for reasoning before inference. Failed attempts consume units. These are admission weights, not money. The per-call usage record expires after 30 days. Apply the product's financial ledger and user rate limits before exposure. No implicit retries or model fallback.
5. Use [CloudFront origin access control](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-restricting-access-to-lambda.html) for both origins. CloudFront signs the origin request. The client hashes the exact POST body and uses a separate application bearer header. Protect these headers from request logging. Test direct URL denial, bad scope, one real streamed answer and citation, rate exhaustion, concurrent reservations, loss of connection and rollback on the target account. An abort in the browser alone cannot establish that a cloud invocation stopped.
6. Keep live voice, processing, memory, autonomous tools and media out until the product needs them. Use an authenticated realtime runtime for voice. Require a real two-way exchange, interruption and server-side termination evidence. Do not infer capability from catalog listings.

## Retirement

Stop admission first. Remove routing only after verifying the replacement or an intentional closure. Check retained storage, remove only rebuildable assets, and delete the stack when safe. The DynamoDB table is retained and can incur charges. Check the final bill and record ownership of any remaining resources.
