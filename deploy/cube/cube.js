// Owned by T35. Cube's own configuration (plain JavaScript, not server code): the per-org app id, the query rewrite that
// enforces the org filter, the per-person policy, the transcript rule and the minimum team size (PRV-003 to PRV-009,
// TRN-013, ORG-008), and the SQL API login (DSH-033). The security context is the JWT the api signs (cube-client.ts).
//
// A failure is reported by throwing `new Error('per_person_disabled')`; the api detects that text and answers 403.

// Members that identify a person (SPECS PRV-003). Any other dimension marked `meta: { person_level: true }` in a model
// must be listed in PERSON_LEVEL_MEMBERS (deploy/cube/test/check_metric_ids.py fails when the two disagree).
const PERSON_LEVEL_NAMES = new Set([
  'user_id',
  'author_email',
  'person_id',
  'author_person_id',
  'owner_person_id',
  'reviewer_person_id',
  'pusher_person_id',
]);
const PERSON_LEVEL_MEMBERS = new Set([]);

// The member that holds the person a row belongs to: a personal key only ever sees its own rows (PRV-004).
const OWN_MEMBER = {
  public_v1_sessions: 'user_id',
  public_v1_token_usage: 'owner_person_id',
  public_v1_session_models: 'owner_person_id',
  public_v1_pr_sessions: 'owner_person_id',
  public_v1_ai_checkpoint_events: 'owner_person_id',
  public_v1_normalized_events: 'owner_person_id',
  public_v1_user_status: 'user_id',
  Commits: 'author_person_id',
  Cost: 'person_id',
  Sessions: 'person_id',
  SeatCost: 'person_id',
  SessionCost: 'person_id',
  CommitCost: 'person_id',
};

// Cubes whose rows are repeated once per reported team of the person (a join on `v_person_team`).
const TEAM_CUBES = new Set([
  'Commits',
  'Funnel',
  'PullRequests',
  'Cost',
  'Sessions',
  'Delivery',
  'SeatCost',
  'Spend',
  'SessionCost',
  'CommitCost',
]);
const TEAM_DIMENSIONS = new Set(['effective_team_id', 'effective_team_name']);
// The session id of these cubes identifies one person's session (PRV-003, review M6).
const SESSION_GRAIN_MEMBERS = new Set([
  'public_v1_sessions.session_id',
  'public_v1_token_usage.session_id',
  'public_v1_session_models.session_id',
  'public_v1_pr_sessions.session_id',
  'public_v1_ai_checkpoint_events.session_id',
  'public_v1_normalized_events.session_id',
  'SessionCost.session_id',
  'CommitCost.session_id',
  // a commit sha names one person's commit and its cost (owner question docs/questions/T35F1-q2.md; loosen by deleting it)
  'CommitCost.commit_sha',
]);
// Filter-only members: they name teams, so they may only be used in a filter, and a caller who cannot see everyone gets
// exactly one `contains` with one team id, never a complement or a list (PRV-009, review).
const SCOPE_MEMBERS = ['Commits.scope_team_id', 'SessionCost.scope_team_id', 'CommitCost.scope_team_id'];
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Members only a caller who sees everyone may use (a session grain with no person member to scope by).
const ADMIN_ONLY_MEMBERS = new Set(['Funnel.session_id']);
// CommitCost members that exist only on rows that carry an allocation (`has_cost = 1`), see CommitCost.yml.
const COST_GRAIN_MEMBERS = new Set([
  'CommitCost.agent',
  'CommitCost.model',
  'CommitCost.session_id',
  'CommitCost.commit_sha',
  'CommitCost.commit_time',
]);
// Hidden members (`public: false` in the models). Cube 1.3 does not enforce `public: false`, so a caller could name them: the
// row key of a cube is one row (a session, commit or PR), and the other flags are for the rewrite's own filters. A caller
// who cannot see everyone may not name them; `org_id` and `owner_person_id` stay allowed because naming them can only
// narrow (the org filter is an AND) or is covered by the person-level rules. deploy/cube/test/check_metric_ids.py fails
// when a model hides a dimension that is in none of these lists.
const HIDDEN_MEMBER_NAMES = new Set(['row_key', 'first_team_row', 'has_cost', 'has_foundry']);
// Hidden members that share a name with a public member of another cube (CommitCost.pr_id is public, G40 item 5).
const HIDDEN_MEMBERS = new Set(['public_v1_pull_requests.pr_id']);
const HIDDEN_HARMLESS_NAMES = new Set(['org_id', 'owner_person_id']);
// Time dimensions whose raw value identifies one session, commit or PR: a caller who cannot see everyone may group them by
// day or coarser only, over whole days (a one-second range or grain would isolate one row).
const TIME_GRAIN_MEMBERS = new Set(['SessionCost.day', 'CommitCost.commit_time', 'CommitCost.merged_at', 'Funnel.week']);
const COARSE_GRAINS = new Set(['day', 'week', 'month', 'quarter', 'year']);
const WHOLE_DAY = /^\d{4}-\d{2}-\d{2}$/;
const TEAMS_CUBE = 'Teams'; // only the team filter, no repeated rows to count once
const TRANSCRIPT_CUBE = 'public_v1_normalized_events';

function splitMember(member) {
  const i = member.indexOf('.');
  return i < 0 ? [member, ''] : [member.slice(0, i), member.slice(i + 1)];
}

function isPersonLevel(member) {
  const [, name] = splitMember(member);
  return PERSON_LEVEL_NAMES.has(name) || PERSON_LEVEL_MEMBERS.has(member);
}

// Every member the query names: dimensions, measures, filters (recursively), time dimensions, order keys, segments.
function collectMembers(query, withFilters = true) {
  const found = new Set();
  const addFilters = (filters) => {
    for (const f of filters || []) {
      if (f.member) found.add(f.member);
      if (f.dimension) found.add(f.dimension);
      if (f.and) addFilters(f.and);
      if (f.or) addFilters(f.or);
    }
  };
  for (const m of query.dimensions || []) found.add(m);
  for (const m of query.measures || []) found.add(m);
  for (const m of query.segments || []) found.add(m);
  for (const t of query.timeDimensions || []) found.add(t.dimension);
  if (withFilters) addFilters(query.filters);
  if (Array.isArray(query.order)) {
    for (const o of query.order) found.add(Array.isArray(o) ? o[0] : o.id);
  } else if (query.order && typeof query.order === 'object') {
    for (const k of Object.keys(query.order)) found.add(k);
  }
  return [...found].filter((m) => typeof m === 'string' && m.includes('.'));
}

// Filters that every row must satisfy: the top level and nested `and`, never `or`.
function conjunctiveFilters(filters, out = []) {
  for (const f of filters || []) {
    if (f.and) conjunctiveFilters(f.and, out);
    else if (f.member && !f.or) out.push(f);
  }
  return out;
}

// Every filter on `member`, with whether it sits inside an `or`.
function filtersOn(member, filters, inOr = false, out = []) {
  for (const f of filters || []) {
    if (f.and) filtersOn(member, f.and, inOr, out);
    else if (f.or) filtersOn(member, f.or, true, out);
    else if ((f.member || f.dimension) === member) out.push({ filter: f, inOr });
  }
  return out;
}

function checkScopeMember(query, ctx, members) {
  for (const scopeMember of SCOPE_MEMBERS) {
    if (!members.includes(scopeMember)) continue;
    if (collectMembers(query, false).includes(scopeMember)) throw new Error('per_person_disabled');
    if (ctx.scope_min_team_size <= 1) continue; // a caller who sees everyone keeps every operator
    for (const { filter, inOr } of filtersOn(scopeMember, query.filters)) {
      const ok =
        !inOr &&
        filter.operator === 'contains' &&
        Array.isArray(filter.values) &&
        filter.values.length === 1 &&
        typeof filter.values[0] === 'string' &&
        UUID_PATTERN.test(filter.values[0]);
      if (!ok) throw new Error('per_person_disabled');
    }
  }
}

function checkTimeGrain(query, member) {
  if ((query.dimensions || []).includes(member)) return false;
  if (filtersOn(member, query.filters).length > 0) return false;
  for (const t of query.timeDimensions || []) {
    if (t.dimension !== member) continue;
    if (!COARSE_GRAINS.has(t.granularity)) return false;
    if (Array.isArray(t.dateRange) && !t.dateRange.every((d) => typeof d === 'string' && WHOLE_DAY.test(d))) return false;
    if (t.dateRange !== undefined && !Array.isArray(t.dateRange) && typeof t.dateRange !== 'string') return false;
  }
  return true;
}

function ownScoped(query, member, personId) {
  if (!personId) return false;
  return conjunctiveFilters(query.filters).some(
    (f) =>
      f.member === member &&
      f.operator === 'equals' &&
      Array.isArray(f.values) &&
      f.values.length === 1 &&
      f.values[0] === personId,
  );
}

function queryRewrite(query, { securityContext }) {
  const ctx = securityContext || {};
  const orgIds = Array.isArray(ctx.org_ids) ? ctx.org_ids : [];
  if (orgIds.length === 0) {
    throw new Error('org_ids missing in the security context');
  }
  if (!Number.isInteger(ctx.scope_min_team_size)) {
    throw new Error('scope_min_team_size missing in the security context');
  }
  const members = collectMembers(query);
  const cubes = [...new Set(members.map((m) => splitMember(m)[0]))];
  if (cubes.includes('SessionCost') && !Number.isInteger(ctx.unlanded_settle_days)) {
    throw new Error('unlanded_settle_days missing in the security context');
  }
  checkScopeMember(query, ctx, members);
  if (ctx.viewable_person_ids !== null && members.some((m) => ADMIN_ONLY_MEMBERS.has(m))) {
    throw new Error('per_person_disabled');
  }
  if (ctx.viewable_person_ids !== null) {
    for (const m of members) {
      if (HIDDEN_MEMBER_NAMES.has(splitMember(m)[1]) || HIDDEN_MEMBERS.has(m)) throw new Error('per_person_disabled');
      if (TIME_GRAIN_MEMBERS.has(m) && !checkTimeGrain(query, m)) throw new Error('per_person_disabled');
    }
  }
  const filters = [...(query.filters || [])];

  // ORG-008: every cube is filtered to the request's org(s).
  for (const cube of cubes) {
    filters.push({ member: `${cube}.org_id`, operator: 'equals', values: orgIds });
  }

  // M32 is empty (no rows, not 0) until Foundry rows exist (CST-009): a query whose only Spend measure is M32 sees only the
  // rows that carry Foundry cost.
  const spendMeasures = (query.measures || []).filter((m) => splitMember(m)[0] === 'Spend');
  if (spendMeasures.length > 0 && spendMeasures.every((m) => m === 'Spend.foundry_cost')) {
    filters.push({ member: 'Spend.has_foundry', operator: 'equals', values: ['1'] });
  }

  // A merged PR with no allocation row has no agent, model or commit: a query by one of those sees only allocation rows.
  if (members.some((m) => COST_GRAIN_MEMBERS.has(m))) {
    filters.push({ member: 'CommitCost.has_cost', operator: 'equals', values: ['1'] });
  }

  const personMembers = members.filter(isPersonLevel);
  const personId = ctx.person_id || null;

  if (ctx.principal === 'personal') {
    // PRV-004: a personal key sees only its own rows, in either flag state.
    if (!personId) throw new Error('per_person_disabled');
    for (const cube of cubes) {
      const own = OWN_MEMBER[cube];
      if (own) filters.push({ member: `${cube}.${own}`, operator: 'equals', values: [personId] });
    }
    for (const m of personMembers) {
      const [cube, name] = splitMember(m);
      if (name !== 'author_email' && OWN_MEMBER[cube] !== name) {
        filters.push({ member: m, operator: 'equals', values: [personId] });
      }
    }
  } else {
    // only an explicit null means "everyone" (an org admin or platform superuser or analyst); a missing value denies
    const seesAll = ctx.viewable_person_ids === null;
    const viewable = Array.isArray(ctx.viewable_person_ids) ? ctx.viewable_person_ids : [];
    const managerView = ctx.per_person_views === true && ctx.role === 'manager' && viewable.length > 0;
    if (personMembers.length > 0) {
      if (ctx.principal === 'service') {
        throw new Error('per_person_disabled');
      }
      const own = personMembers.every((m) => ownScoped(query, m, personId));
      if (own || seesAll) {
        // own rows, or an org admin or platform superuser or analyst (the api audit-logs it)
      } else if (managerView) {
        for (const m of personMembers) {
          filters.push({ member: m, operator: 'equals', values: viewable });
        }
      } else {
        throw new Error('per_person_disabled');
      }
    }
    // The session id of a session-grain public cube names one person's session, so it is person-level too: a caller
    // who may not see others needs the cube's own person member scoped to themselves (docs/questions/T35-q4.md).
    for (const m of members.filter((x) => SESSION_GRAIN_MEMBERS.has(x))) {
      const cube = splitMember(m)[0];
      const ownMember = `${cube}.${OWN_MEMBER[cube]}`;
      if (ctx.principal === 'service') throw new Error('per_person_disabled');
      if (seesAll || ownScoped(query, ownMember, personId)) continue;
      if (managerView) {
        filters.push({ member: ownMember, operator: 'equals', values: viewable });
        continue;
      }
      throw new Error('per_person_disabled');
    }
  }
  // TRN-013: transcript text only for its owner, org admins and platform superusers (analysts and managers excluded).
  if (cubes.includes(TRANSCRIPT_CUBE) && ctx.can_read_transcripts !== true && ctx.principal !== 'personal') {
    if (!personId) throw new Error('per_person_disabled');
    filters.push({ member: `${TRANSCRIPT_CUBE}.owner_person_id`, operator: 'equals', values: [personId] });
  }

  // PRV-009: a team below min_team_size is reported as an ancestor (the view) or left out of team-level results; a
  // query without a team dimension counts every row once.
  for (const cube of cubes) {
    if (!TEAM_CUBES.has(cube) && cube !== TEAMS_CUBE) continue;
    const usesTeam = members.some((m) => {
      const [c, name] = splitMember(m);
      return c === cube && (TEAM_DIMENSIONS.has(name) || (cube === TEAMS_CUBE && name === 'team_id'));
    });
    if (usesTeam) {
      filters.push({ member: `${cube}.effective_team_id`, operator: 'set' });
    } else if (cube !== TEAMS_CUBE) {
      filters.push({ member: `${cube}.first_team_row`, operator: 'equals', values: ['1'] });
    }
  }

  return { ...query, filters };
}

// A SQL API connection keeps the context it was given for as long as it stays open: a key revoked, or a setting such as
// per_person_views changed, after the login reaches that connection only when it reconnects (docs/handoffs/T35.md).
const SQL_AUTH_TIMEOUT_MS = 5000;

// DSH-033: `user` is the org slug, `password` an API key. The api decides (it holds the keys) and returns the security
// context `/api/cube/load` would use for that key. Reached from inside the cluster only.
async function checkSqlAuth(req, user, password) {
  const base = process.env.GITAI_API_INTERNAL_URL || 'http://api:8080';
  let response;
  try {
    response = await fetch(`${base}/internal/cube/sql-auth`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ org: user, key: password }),
      signal: AbortSignal.timeout(SQL_AUTH_TIMEOUT_MS),
    });
  } catch (e) {
    // an api that is down or slow is not a wrong password
    throw new Error('Authentication is temporarily unavailable, try again');
  }
  if (response.status >= 500) {
    throw new Error('Authentication is temporarily unavailable, try again');
  }
  if (!response.ok) {
    throw new Error('Incorrect user name or password');
  }
  const securityContext = await response.json();
  return { password, securityContext };
}

module.exports = {
  contextToAppId: ({ securityContext }) => 'org_' + [...((securityContext && securityContext.org_ids) || [])].sort().join('_'),
  queryRewrite,
  checkSqlAuth,
};
