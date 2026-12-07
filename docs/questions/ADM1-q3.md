# ADM1-q3: enterprise-wide identity lookups and orgs that opted out of the token

**Passages:** docs/09-build-contracts.md section 10 G28 and G34 item 2 (identities are deployment-wide), `worker/src/jobs/identity_sync.ts` (`syncSaml`, `applyIdentity`).

**Problem:** `github.identity_pat_enabled = false` stops the token being used for that org's installations. But the enterprise SAML and OIDC lookups run when any org with the switch on has no org-level provider, and they return every identity of the enterprise. `applyIdentity` then links by email across the deployment, so a person who belongs to an opted-out org can be linked from another org's lookup.

**Decision wanted:** accept this (links are only made on unambiguous evidence, and the link table is deployment-wide), or have `applyIdentity` link only people who are members of an org with the switch on (a membership join per identity, and a rule for people with no membership).
