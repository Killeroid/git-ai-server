# Data collection brief for legal counsel: git-ai Teams server

**Prepared by:** Engineering (Data and AI), 28 October 2026
**Status:** design stage. Nothing is built or deployed yet.
**What we need:** advice on the questions in section 6 before the pilot. This brief describes the system as currently specified; it is not a legal assessment.

## 1. What the system is
An internal service, hosted in the operating organisation's own Azure subscription, that measures how AI coding tools are used in software development and what happens to the code they write. It collects data from three places:
1. **The git-ai tool** on developers' machines, which records which lines of each commit were written by an AI agent.
2. **Claude Code telemetry** (OpenTelemetry) and, later, telemetry from other AI coding tools.
3. **GitHub**, through a GitHub App: pushes, pull requests, reviews, comments, CI results and deployments.

The purpose is to answer organisation-level questions: how much shipped code is AI-written, whether it lasts as long as human-written code, whether delivery has changed since adoption, and what AI tools cost. No data leaves the deploying organisation's Azure tenant. Anthropic and GitHub don't receive any of this data from the system.

## 2. Who is affected
Every engineer who has git-ai or Claude Code rolled out to them (up to about 1,000), plus anyone whose activity appears in the GitHub organisation (including reviewers who don't use AI tools). **HR to confirm headcount by country and which staff are covered by works councils.**

## 3. What is collected about each person
Everything below is linked to an identifiable person from the moment it's collected, through their work email (which is the same in Entra ID and GitHub).

| Data | Source | Starts | Retention (current spec) | Who can see it (current spec) |
|---|---|---|---|---|
| **Authorship notes**: per commit, which lines were written by AI, which agent and model, session IDs, git author name and email | git-ai, every commit | rollout | no limit | authenticated users and the git-ai tool (same visibility as the code) |
| **Agent session transcripts**: prompts, agent responses and tool calls, with secrets redacted on the device. Repos on an exclusion list keep metadata only. | git-ai | rollout | **open, for your advice** | the session owner and admins; admin reads are logged |
| **Usage events**: commits, per-file edit checkpoints with line counts, token usage and estimated cost | git-ai | rollout | raw 400 days; aggregates no limit | dashboards (team level only, see §4) |
| **Claude Code telemetry**: accepted and rejected edits, active time, API requests and errors, tool use, estimated cost. Prompt and response content is switched off and stripped on arrival. | Claude Code | rollout | raw 90 days; aggregates no limit | dashboards (team level only) |
| **Other AI tools' telemetry before they are vetted**: everything the tool sends, which **may include prompts** | other tools | when a developer's tool sends it | 90 days | admins only; not in dashboards |
| **GitHub activity**: pushes, pull requests, reviews, review comment text, CI results, deployments, linked to the person's GitHub login | GitHub | **18 months back from installation**, then ongoing | comment and review text **open**; the rest no limit | dashboards (team level only); review text for later classification |
| **Identity**: name, email, Entra groups (teams), GitHub login | Entra ID, GitHub | rollout | while employed (leaver handling open) | admins |
| **Client information**: tool version, operating system, last upload time | git-ai | rollout | no limit | admins (coverage and support) |
| **Raw upload copies**: an exact copy of every upload, kept for recovery | git-ai | rollout | 35 days (proposed) | none (system recovery only) |
| **Audit log**: who viewed what, admin actions | the system | rollout | no limit | admins |

## 4. How the data is shown
- **Dashboards are team-level by default.** Teams smaller than five people are merged into their parent team.
- **Per-person views and filters are built but switched off** by an organisation-wide setting. The current plan (decision D22) is to switch them on only after HR, legal and works-council sign-off, and then only for managers and admins, with every access logged. **This decision is paused pending your advice.**
- While per-person views are off, a person can always see **their own** data.
- Pull request pages show, line by line, which lines were AI-written. The pull request's author is already visible to everyone with access to the repository in GitHub.
- **Technically**, admins and engineers with database access can query person-level data at any time. The setting controls the application, not the database.

## 5. Controls already in the design
- Hosted in the deploying organisation's Azure tenant, private network, encryption in transit and at rest, secrets in Key Vault.
- Prompt and response content is not collected through telemetry; transcripts come only through git-ai, with secrets redacted on the device.
- A repository exclusion list stops transcripts from sensitive repositories being stored.
- Transcript access is limited to the session owner, the org's admins and platform superusers, and every access by someone other than the owner is logged.
- Planned: configurable retention per data type, and an erasure job for leavers and individual requests.

## 6. Questions for counsel
1. **Co-determination trigger.** In each jurisdiction in scope, does introducing the system (collecting person-attributable data) require works-council co-determination, for example under §87(1) no. 6 BetrVG in Germany, even while per-person views are switched off? If so, what must the agreement cover, and must it be in place before the pilot?
2. **DPIA.** Is a data protection impact assessment required, and who owns it?
3. **Lawful basis and notice.** What is the lawful basis for each data category in §3, and what must employees be told before rollout?
4. **Transcripts.** May agent session transcripts (prompts and responses) be stored at all? If so, are "owner plus logged admin access" and a repository exclusion list sufficient, and what retention period applies?
5. **Unvetted tools.** We keep everything other AI tools send, including possible prompt content, in an admin-only store for 90 days until the tool is reviewed. Is that compatible with data minimisation, or must it be filtered on arrival?
6. **Historical GitHub data.** May we import 18 months of existing GitHub activity to set a baseline from before AI adoption?
7. **Retention.** What periods apply to transcripts, review and comment text, raw upload copies and the items currently kept without limit?
8. **Erasure and leavers.** What must be deleted or pseudonymised when someone leaves or makes an erasure request? Authorship notes also record the git author, which is part of the code history the whole team relies on.
9. **Per-person views (D22).** Under what conditions, with what sign-offs and safeguards, may per-person views be enabled? May any of this data be used in performance management?
10. **Cross-border access.** Are there restrictions on admins in other countries accessing this data, given the Azure region chosen?

## 7. Contact
The project owner. The full technical specification is available on request.
https://claude.ai/artifact/ChAeXNcoijyecV5ZZyLqnZ.