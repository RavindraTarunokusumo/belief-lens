// Tier / escalation / grounding decisions (CONTRACT section 4). Pure functions.

/** Returns the field name of the first satisfied `<field>_gte` threshold, or null. */
export function escalationTrigger(anyOf, triage) {
  if (!anyOf || !triage || typeof triage !== 'object') return null;
  for (const [key, threshold] of Object.entries(anyOf)) {
    const m = /^(.+)_gte$/.exec(key);
    if (!m) continue;
    const score = Number(triage[m[1]]);
    if (Number.isFinite(score) && Number.isFinite(threshold) && score >= threshold) return m[1];
  }
  return null;
}

/**
 * Decide tier, model, escalation and grounding for a call.
 * kind: 'triage' or a module id. triage: Stage 1 result (only used in phase 2 for modules).
 */
export function resolveRoute(config, kind, triage = null) {
  const { routing, tiers } = config;
  let tier = kind === 'triage' ? routing.triage : routing.modules[kind];
  let escalated = false;
  let trigger = null;

  const esc = routing.escalation;
  if (kind !== 'triage' && routing.phase === 2 && esc && esc.modules.includes(kind)) {
    trigger = escalationTrigger(esc.anyOf, triage);
    // CONTRACT section 4: when the rule fires, use escalation.to and report escalated = true.
    if (trigger) {
      tier = esc.to;
      escalated = true;
    }
  }

  const g = config.grounding;
  const grounded = Boolean(kind !== 'triage' && g && g.enabled && g.modules.includes(kind));
  const plugins = grounded ? [{ id: 'web', max_results: g.maxResults }] : undefined;

  return { kind, tier, model: tiers[tier].model, escalated, trigger, grounded, plugins };
}
