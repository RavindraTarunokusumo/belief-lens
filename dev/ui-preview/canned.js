// Canned analysis results for dev/ui-preview/index.html (fictional article about Port Alder).
// Every anchor quote below appears verbatim in the article text, except one deliberately
// unfindable quote in `rhetoric` that demonstrates the "no jump affordance" rendering.

export const CANNED = {
  triage: {
    content_type: 'Opinion/Editorial',
    tldr:
      "Port Alder's harbor board voted 5–2 to approve a $48 million waterfront plan that gives a private marina operator a 30-year lease on the Old Quay. Supporters say the quay needs about $19 million in repairs the city cannot fund; opponents say public land is being given away without consulting fishing crews.",
    rhetoric_density: 7,
    verifiable_claim_count: 9,
    ideological_framing: 6,
    recommended_modules: ['assumptions', 'rhetoric'],
  },

  core_claim: {
    original_hook: 'Port Alder Sells Out Its Harbor: Board Rams Through Waterfront Plan in Dead of Night',
    neutral_claim:
      "Port Alder's harbor board voted 5–2 on Tuesday to approve a $48 million waterfront redevelopment plan that includes a 30-year private marina lease on the Old Quay.",
    removed_framing: ['Sells Out', 'Rams Through', 'Dead of Night'],
    anchor: { quote: 'Port Alder Sells Out Its Harbor: Board Rams Through Waterfront Plan in Dead of Night', t: -1 },
  },

  fact_spin: {
    facts: [
      {
        statement: 'The harbor board approved the redevelopment plan by a 5–2 vote on Tuesday.',
        evidence_type: 'observable_event',
        anchor: { quote: 'the Port Alder Harbor Board voted 5–2 on Tuesday to approve a $48 million waterfront redevelopment plan', t: -1 },
      },
      {
        statement: 'The mayor said the city cannot afford the quay repairs on its own.',
        evidence_type: 'direct_quote',
        // spans an inline <em> in the article
        anchor: { quote: 'a careful, deliberate step toward fixing a quay that has been crumbling for two decades', t: -1 },
      },
      {
        statement: "The board's engineering report, filed 2 March, estimates about $19 million in structural repairs.",
        evidence_type: 'document',
        anchor: { quote: "According to the board's own engineering report, filed on 2 March, the quay needs roughly $19 million in structural repairs", t: -1 },
      },
      {
        statement: 'Four of the quay’s eleven berths are currently closed.',
        evidence_type: 'metric',
        anchor: { quote: 'four of its eleven berths are already closed', t: -1 },
      },
      {
        statement: 'The harbor fund ended last year with a $2.3 million deficit.',
        evidence_type: 'attributed_report',
        anchor: { quote: 'City finance records show the harbor fund ended last year with a $2.3 million deficit', t: -1 },
      },
      {
        statement: 'Fishing crews were not consulted before the vote, per the board minutes.',
        evidence_type: 'document',
        anchor: { quote: 'were not consulted before the vote, according to the minutes', t: -1 },
      },
      {
        statement: 'The plan was posted to the board website nine days before the vote.',
        evidence_type: 'observable_event',
        anchor: { quote: "The plan was first posted to the board's website nine days before the vote", t: -1 },
      },
    ],
    spin: [
      {
        statement: 'The lease is characterized as a giveaway of public land that residents will regret.',
        spin_type: 'value_judgment',
        anchor: { quote: 'the lease amounts to a giveaway of public land that residents will regret for a generation', t: -1 },
      },
      {
        statement: 'The investment is predicted to turn the district into a thriving destination within five years.',
        spin_type: 'prediction',
        anchor: { quote: "the company's investment will inevitably transform the district into a thriving destination within five years", t: -1 },
      },
      {
        statement: 'The vote is framed as a late-night maneuver rather than a scheduled session.',
        spin_type: 'characterization',
        anchor: { quote: 'In a late-night session that stretched past 11 p.m.', t: -1 },
      },
      {
        statement: 'A comparable Cullen Bay lease is implied to have caused the decline in working boats.',
        spin_type: 'unattributed_claim',
        anchor: { quote: 'a comparable lease in neighboring Cullen Bay was followed by a 12 percent drop in the number of working boats', t: -1 },
      },
    ],
  },

  assumptions: {
    thesis: 'The harbor plan was pushed through a rushed process that favors a private operator over public and working-waterfront interests.',
    assumptions: [
      {
        premise: 'A quick or late vote implies a lack of legitimate deliberation.',
        category: 'moral',
        why_needed: 'The headline treats timing as evidence of bad faith, which only follows if process speed signals poor decision quality.',
        anchor: { quote: 'In a late-night session that stretched past 11 p.m.', t: -1 },
      },
      {
        premise: 'Public ownership of the land is preferable to a long-term private lease that funds repairs.',
        category: 'ideological',
        why_needed: 'Calling the lease a giveaway presumes that retained ownership of the land matters more than the quay’s repair funding.',
        anchor: { quote: 'a giveaway of public land that residents will regret for a generation', t: -1 },
      },
      {
        premise: 'Leisure development will displace, rather than coexist with, the working fishing fleet.',
        category: 'economic',
        why_needed: 'The concern for fishing crews assumes marina use and commercial moorings compete for the same berths.',
        anchor: { quote: 'Fishing crews who have moored at the Old Quay since the 1970s were not consulted before the vote', t: -1 },
      },
      {
        premise: 'The Cullen Bay outcome is a reliable guide to what will happen in Port Alder.',
        category: 'causal',
        why_needed: 'Citing one neighboring lease as a precedent presumes similar conditions and a similar cause for the fleet’s decline.',
        anchor: { quote: 'a comparable lease in neighboring Cullen Bay was followed by a 12 percent drop', t: -1 },
      },
    ],
  },

  omissions: {
    missing_context: [
      {
        point: 'How the lease price and terms compare with other harbor leases in the region.',
        why_it_matters: 'Without a benchmark, readers cannot tell whether $400,000 a year is high, low or typical.',
      },
      {
        point: 'The alternatives the board considered, including public bonds or state repair grants.',
        why_it_matters: 'The story presents the lease as the only route to repairs, which shapes how the vote reads.',
      },
      {
        point: 'Whether the berth closures stem from deferred maintenance or sudden damage.',
        why_it_matters: 'The cause affects who is seen as responsible for the quay’s state.',
      },
    ],
    unmentioned_stakeholders: [
      { stakeholder: 'Brightwater Holdings', perspective: 'Would likely stress the private capital at risk and the public access commitments it has made.' },
      { stakeholder: 'Nearby small businesses and bait shops', perspective: 'May emphasize foot traffic gains, or worry about rising rents around the quay.' },
      { stakeholder: 'City finance staff', perspective: 'Could explain how the harbor fund deficit constrains the options available.' },
    ],
    counterarguments: [
      'A long lease with fixed public-access conditions may protect the quay better than continued deferral.',
      'Fleet decline in Cullen Bay began years before its lease, so the lease may not be the cause.',
      'A 30-day comment window leaves room to renegotiate terms before the agreement takes effect.',
    ],
  },

  rhetoric: {
    overall_tone: 'Indignant, with sympathetic framing of opponents',
    techniques: [
      {
        technique: 'loaded_language',
        explanation: 'Verbs like "sells out" and "rams through" cast the vote as a betrayal before any facts are presented.',
        anchor: { quote: 'Port Alder Sells Out Its Harbor: Board Rams Through Waterfront Plan in Dead of Night', t: -1 },
      },
      {
        technique: 'loaded_language',
        explanation: 'Describing the lease as a "giveaway" assigns a value judgment to a contract that includes annual payments.',
        anchor: { quote: 'giveaway of public land', t: -1 },
      },
      {
        technique: 'strawman',
        explanation: 'Opponents are summarized by their least charitable possible motive instead of their stated objections.',
        anchor: { quote: 'would rather watch the harbor rot than see anything change', t: -1 },
      },
      {
        technique: 'appeal_to_fear',
        explanation: 'The prediction of lasting regret invites readers to fear an irreversible loss rather than weigh the terms.',
        anchor: { quote: 'residents will regret for a generation', t: -1 },
      },
      {
        technique: 'cherry_picking',
        explanation: 'A single nearby lease is cited as precedent while the longer-running fleet decline is relegated to a clause.',
        anchor: { quote: 'a 12 percent drop in the number of working boats using the harbor', t: -1 },
      },
      {
        technique: 'false_dilemma',
        explanation: 'The framing leaves two options, sell the harbor or lose it, and does not consider intermediate arrangements.',
        // Deliberately not present in the article: renders as a plain italic quote with no jump chip.
        anchor: { quote: 'residents were shut out of the process entirely', t: -1 },
      },
    ],
  },
};
