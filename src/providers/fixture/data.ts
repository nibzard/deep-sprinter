import type { FixtureSetInput } from './schema';

const ANSWERABLE_QUESTION = 'How do fast inference providers change the economics of deep research?';
const AMBIGUOUS_QUESTION = 'How popular is Python?';
const INSUFFICIENT_QUESTION = 'What will Qwen inference cost in 2030?';

const INTENT_LABELS = ['lookup', 'extraction', 'comparison', 'synthesis'];

const TOKEN_PRICING_SNIPPET =
  'The illustrative price list for the hosted Qwen research model has two rates. Input tokens cost $0.50 per million. Output tokens cost $1.00 per million. It states no price for 2030.';

const RETRIEVAL_HALF_CLAIM =
  'In an illustrative Deep run, search and extraction are nearly half of the shared research cost.';

const RETRIEVAL_HALF_QUOTE = 'Retrieval adds $0.200, so search and extraction are nearly half of the research cost.';

const SNAKE_LENGTH_CLAIM = 'The reticulated python grows to a length of more than 6 meters.';

/**
 * The default fixture set of spec.md §13.4: one answerable question, one ambiguous question and one question with
 * insufficient evidence. Each document, each claim and each verdict is stored test data. The numbers are the
 * illustrative values of spec.md §2.4 and §12.2, not prices or measurements.
 *
 * A stored decision depends on its text only: `classify`, `judge` and `score` get no question. For that reason, a
 * relevance verdict is stored only for a document that belongs to one question.
 */
export const DEFAULT_FIXTURE_SET: FixtureSetInput = {
  version: 1,
  name: 'deep-sprinter-default',
  documents: [
    {
      id: 'cost-model',
      url: 'https://fixture.example.org/cost-model',
      title: 'Illustrative cost model of a deep research run',
      publishedAt: '2026-11-20T09:00:00.000Z',
      independenceGroup: 'cost-model',
      keywords: ['research', 'cost', 'economics', 'retrieval', 'search', 'extraction', 'budget', 'spend', 'model', 'tokens', 'deep', 'providers'],
      snippet:
        'Retrieval adds $0.200 to the shared research subtotal of $0.396, so search and extraction are nearly half of the research cost of an illustrative Deep run.',
      content: [
        'An illustrative Deep run makes 80 search API requests: 60 calls to the broad search provider and 20 calls to the complementary provider. At $0.001 per broad call and $0.007 per complementary call, retrieval costs $0.200.',
        '',
        'The shared research subtotal is $0.396. It contains retrieval, the decision model and the research model. Retrieval adds $0.200, so search and extraction are nearly half of the research cost.',
        '',
        'Synthesis with the research model costs $0.026, so the total is $0.422. The numbers are illustrative rates of a cost model, not prices. Live prices, quotas and account limits are deployment configuration.',
      ].join('\n'),
    },
    {
      id: 'search-pricing',
      url: 'https://fixture.example.org/search-pricing',
      title: 'Per-request search pricing sets the retrieval budget',
      publishedAt: '2026-11-18T14:30:00.000Z',
      keywords: ['search', 'pricing', 'price', 'retrieval', 'request', 'budget', 'calls', 'provider', 'cost'],
      snippet:
        'The illustrative price list charges $0.001 for each broad search call and $0.007 for each complementary call. Only a billable API call spends money.',
      content: [
        'The illustrative price list charges $0.001 for each broad search call and $0.007 for each complementary call. A run that sends 60 broad calls spends $0.060. A run that sends 20 complementary calls spends $0.140.',
        '',
        'A query is a string. Only a billable API call spends money. A run sends each query once, so that one query string does not become two calls.',
      ].join('\n'),
    },
    {
      id: 'token-pricing',
      url: 'https://fixture.example.org/token-pricing',
      title: 'Token price lists for hosted research models',
      publishedAt: '2026-11-25T08:00:00.000Z',
      keywords: ['token', 'tokens', 'pricing', 'price', 'input', 'output', 'model', 'qwen', 'inference', 'cost', 'providers'],
      snippet: TOKEN_PRICING_SNIPPET,
      content: [
        'The illustrative price list for the hosted Qwen research model has two rates. Input tokens cost $0.50 per million. Output tokens cost $1.00 per million. The decision model costs $0.042 per million input tokens.',
        '',
        'A rate applies from its effective date. The list states no price for 2030, because a provider sets the price for a future year only in a commitment.',
      ].join('\n'),
    },
    {
      id: 'synthesis-cost',
      url: 'https://fixture.example.org/synthesis-cost',
      title: 'Synthesis: a small share of the cost, a large share of the latency',
      independenceGroup: 'cost-model',
      keywords: ['synthesis', 'cost', 'latency', 'report', 'writer', 'tokens', 'economics', 'model'],
      snippet:
        'With the research model, synthesis costs $0.026 of a $0.422 run. The frontier writer adds $0.184 to the run total.',
      content: [
        'Synthesis with the research model costs $0.026 for 40K input tokens and 6K output tokens. Synthesis with the frontier writer costs $0.210. The frontier writer adds $0.184 to the run total.',
        '',
        'Synthesis is a small share of the cost. Its long output makes it a large share of the latency of a run.',
      ].join('\n'),
    },
    {
      id: 'latency-targets',
      url: 'https://fixture.example.org/latency-targets',
      title: 'Latency targets for Fast and Deep research',
      publishedAt: '2026-11-12T11:00:00.000Z',
      keywords: ['latency', 'targets', 'fast', 'deep', 'research', 'report', 'seconds', 'budget', 'time'],
      snippet:
        'Fast research has an evidence-collection budget of 8 seconds and a report complete target of 25 seconds at p50. Deep research has 20 seconds and 60 seconds.',
      content: [
        'Fast research has an evidence-collection budget of 8 seconds and a report complete target of 25 seconds at p50. Deep research has an evidence-collection budget of 20 seconds and a report complete target of 60 seconds at p50.',
        '',
        'The targets are engineering defaults, not measured service levels. Faster inference moves more of the time budget from waiting to research.',
      ].join('\n'),
    },
    {
      id: 'decode-speed',
      url: 'https://fixture.example.org/decode-speed',
      title: 'Decode speed sets a floor for report latency',
      keywords: ['decode', 'speed', 'inference', 'fast', 'latency', 'tokens', 'seconds', 'model', 'throughput'],
      snippet:
        'A report of 6,000 output tokens takes at least 6 seconds at 1,000 tokens per second and at least 2 seconds at 3,000 tokens per second.',
      content: [
        'A report of 6,000 output tokens takes at least 6 seconds when the model decodes 1,000 tokens per second. It takes at least 2 seconds when the model decodes 3,000 tokens per second.',
        '',
        'The decode rate of one stream is a benchmark, not an assurance for many concurrent streams. Concurrent streams share the capacity of the provider.',
      ].join('\n'),
    },
    {
      id: 'cost-model-roundup',
      url: 'https://fixture.example.org/news/cost-model-roundup',
      title: 'Roundup: what a deep research run costs',
      publishedAt: '2026-11-21T07:45:00.000Z',
      independenceGroup: 'cost-model',
      keywords: ['research', 'cost', 'economics', 'retrieval', 'roundup', 'search', 'extraction', 'deep'],
      snippet:
        'A roundup of an illustrative cost model: search and extraction are nearly half of the research cost of a Deep run. The roundup adds no independent source.',
      content: [
        'This roundup repeats an illustrative cost model. Retrieval adds $0.200, so search and extraction are nearly half of the research cost.',
        '',
        'The roundup adds no independent source. It cites the original cost model.',
      ].join('\n'),
    },
    {
      id: 'cost-estimate-alternative',
      url: 'https://fixture.example.org/cost-estimate-alternative',
      title: 'An alternative estimate: retrieval below a quarter of the cost',
      keywords: ['cost', 'estimate', 'alternative', 'retrieval', 'search', 'economics', 'budget', 'assumptions'],
      snippet:
        'With 20 broad search calls and stored excerpts, retrieval costs $0.020 of a $0.216 run. Under these assumptions, retrieval is below a quarter of the cost.',
      content: [
        'An alternative estimate makes different assumptions. It sends 20 broad search calls at $0.001 each, and it reuses excerpts that an earlier run stored. Retrieval then costs $0.020 of a run total of $0.216.',
        '',
        'Under these assumptions, retrieval is below a quarter of the cost. The estimate depends on how many sources an earlier run stored.',
      ].join('\n'),
    },
    {
      id: 'python-language-survey',
      url: 'https://fixture.example.org/python/language-survey',
      title: 'Developer survey: the share who write Python',
      publishedAt: '2026-10-30T12:00:00.000Z',
      keywords: ['python', 'popular', 'popularity', 'developers', 'survey', 'language', 'programming', 'share'],
      snippet:
        'In an illustrative 2026 survey, 38% of the 2,000 respondents reported that they wrote Python code in the past year.',
      content: [
        'An illustrative survey of 2026 asked 2,000 developers which languages they wrote in the past year. 38% of the 2,000 respondents reported that they wrote Python code.',
        '',
        'The survey measured a programming language. It did not measure any other meaning of the word.',
      ].join('\n'),
    },
    {
      id: 'python-language-docs',
      url: 'https://fixture.example.org/python/language-docs',
      title: 'Python programming language: an introduction',
      keywords: ['python', 'language', 'programming', 'popular', 'popularity', 'interpreter', 'package'],
      snippet: 'Python is a programming language that an interpreter runs. A count of projects is one measure of popularity.',
      content: [
        'Python is a programming language. An interpreter runs its code on many operating systems. Its package repository is one sign of its use.',
        '',
        'A count of projects is one measure of popularity. It does not show how many people use a language.',
      ].join('\n'),
    },
    {
      id: 'python-snake',
      url: 'https://fixture.example.org/python/snake',
      title: 'Python: a genus of snakes',
      keywords: ['python', 'snake', 'snakes', 'genus', 'reptile', 'popular'],
      snippet: 'Pythons are snakes without venom. The reticulated python grows to a length of more than 6 meters.',
      content: [
        'Pythons are snakes without venom. They live in Africa, Asia and Australia. The reticulated python grows to a length of more than 6 meters.',
        '',
        'Some species are popular as pets, so trade rules protect several of them.',
      ].join('\n'),
    },
  ],
  cases: [
    {
      id: 'answerable',
      kind: 'answerable',
      question: ANSWERABLE_QUESTION,
      plan: {
        question: ANSWERABLE_QUESTION,
        requiredQuestions: [
          { id: 'rq-cost-shares', text: 'Which shares of the cost of a run do retrieval, decisions and synthesis have?', importance: 1 },
          { id: 'rq-latency', text: 'How does inference speed change the time budget of a run?', importance: 0.8 },
          { id: 'rq-counter', text: 'Under which assumptions is retrieval a small share of the cost?', importance: 0.6 },
        ],
        branches: [
          {
            id: 'b-cost-shares',
            objective: 'Find the shares of retrieval, decisions and synthesis in the cost of a research run.',
            requiredQuestionIds: ['rq-cost-shares'],
            queries: ['deep research cost model', 'search pricing per request', 'token pricing research model', 'synthesis cost'],
            hypothesis: 'Retrieval is the largest share of the research cost.',
          },
          {
            id: 'b-latency',
            objective: 'Find how inference speed changes the time budget of a research run.',
            requiredQuestionIds: ['rq-latency'],
            queries: ['decode speed report latency', 'latency targets fast deep research'],
          },
          {
            id: 'b-counter',
            objective: 'Find estimates under which retrieval is a small share of the cost of a research run.',
            requiredQuestionIds: ['rq-counter'],
            queries: ['alternative cost estimate retrieval', 'stored excerpts retrieval cost'],
            hypothesis: 'With few search calls and stored excerpts, retrieval is a small share of the cost.',
          },
        ],
      },
      analyses: [
        {
          branchId: 'b-cost-shares',
          followUpQueries: ['extraction pricing per document'],
          notes: 'Four sources state the cost shares. Three of them share one independence group. The price of extraction is still open.',
        },
        {
          branchId: 'b-latency',
          followUpQueries: [],
          notes: 'The decode speed and the latency targets answer the question. No follow-up query is necessary.',
        },
        {
          branchId: 'b-counter',
          followUpQueries: [],
          notes: 'One source gives an alternative estimate with different assumptions. It contradicts the main estimate.',
        },
      ],
      claims: [
        { text: RETRIEVAL_HALF_CLAIM, quote: RETRIEVAL_HALF_QUOTE, document: 'cost-model' },
        {
          text: 'The illustrative Deep run makes 80 search API requests: 60 broad calls and 20 complementary calls.',
          quote:
            'An illustrative Deep run makes 80 search API requests: 60 calls to the broad search provider and 20 calls to the complementary provider.',
          document: 'cost-model',
        },
        { text: 'Only a billable API call spends money.', quote: 'Only a billable API call spends money.', document: 'search-pricing' },
        {
          text: 'The illustrative rates of the hosted research model are $0.50 per million input tokens and $1.00 per million output tokens.',
          quote: 'Input tokens cost $0.50 per million. Output tokens cost $1.00 per million.',
          document: 'token-pricing',
        },
        {
          text: 'The frontier writer adds $0.184 to the illustrative run total.',
          quote: 'The frontier writer adds $0.184 to the run total.',
          document: 'synthesis-cost',
        },
        {
          text: 'Fast research has an evidence-collection budget of 8 seconds.',
          quote: 'Fast research has an evidence-collection budget of 8 seconds',
          document: 'latency-targets',
        },
        {
          text: 'A report of 6,000 output tokens takes at least 2 seconds when the model decodes 3,000 tokens per second.',
          quote: 'It takes at least 2 seconds when the model decodes 3,000 tokens per second.',
          document: 'decode-speed',
        },
        { text: RETRIEVAL_HALF_CLAIM, quote: RETRIEVAL_HALF_QUOTE, document: 'cost-model-roundup' },
        {
          text: 'Under different assumptions, retrieval is below a quarter of the illustrative run cost.',
          quote: 'Under these assumptions, retrieval is below a quarter of the cost.',
          document: 'cost-estimate-alternative',
        },
      ],
      classifications: [
        { text: ANSWERABLE_QUESTION, labels: INTENT_LABELS, decision: { label: 'synthesis', score: 0.9 } },
        { text: ANSWERABLE_QUESTION, labels: ['simple', 'moderate', 'complex'], decision: { label: 'complex', score: 0.8 } },
        {
          text:
            'A roundup of an illustrative cost model: search and extraction are nearly half of the research cost of a Deep run. The roundup adds no independent source.',
          labels: ['primary', 'derivative'],
          decision: { label: 'derivative', score: 0.95 },
        },
        {
          text:
            'With 20 broad search calls and stored excerpts, retrieval costs $0.020 of a $0.216 run. Under these assumptions, retrieval is below a quarter of the cost.',
          labels: ['relevant', 'irrelevant'],
          decision: { label: 'relevant', score: 0.7 },
        },
      ],
      judgments: [
        { claim: RETRIEVAL_HALF_CLAIM, passage: RETRIEVAL_HALF_QUOTE, decision: { label: 'supports', score: 0.95 } },
        {
          claim: 'Under different assumptions, retrieval is below a quarter of the illustrative run cost.',
          passage:
            'A roundup of an illustrative cost model: search and extraction are nearly half of the research cost of a Deep run. The roundup adds no independent source.',
          decision: { label: 'contradicts', score: 0.7 },
        },
        { claim: RETRIEVAL_HALF_CLAIM, passage: TOKEN_PRICING_SNIPPET, decision: { label: 'insufficient', score: 0.9 } },
      ],
      scores: [
        {
          prompt: 'How important is the gap: the price of extraction per document?',
          candidate: 'b-cost-shares',
          decision: { label: 'score', score: 0.6 },
        },
      ],
    },
    {
      id: 'ambiguous',
      kind: 'ambiguous',
      question: AMBIGUOUS_QUESTION,
      plan: {
        question: AMBIGUOUS_QUESTION,
        // spec.md §4.2: a plan states its assumptions about an ambiguous question. The member passes to the caller.
        assumptions: [
          { id: 'asm-language', text: 'The question is about the Python programming language, which is the most common reading.' },
        ],
        requiredQuestions: [
          { id: 'rq-meaning', text: 'Which meaning of the word does the question use?', importance: 1 },
          { id: 'rq-popularity', text: 'How many people write Python, or how common is the other thing?', importance: 0.8 },
        ],
        branches: [
          {
            id: 'b-language',
            objective: 'Find measures of the popularity of the Python programming language.',
            requiredQuestionIds: ['rq-meaning', 'rq-popularity'],
            queries: ['Python programming language popularity survey', 'Python package repository projects'],
            hypothesis: 'The question is about the programming language.',
          },
          {
            id: 'b-other-meanings',
            objective: 'Find other meanings of the word and a measure of how common each is.',
            requiredQuestionIds: ['rq-meaning', 'rq-popularity'],
            queries: ['Python snake', 'Python meaning'],
            hypothesis: 'The question is about the snake or about another thing that has the name.',
          },
        ],
      },
      analyses: [
        {
          branchId: 'b-language',
          followUpQueries: ['Python developers survey share'],
          notes: 'Two sources measure the use of the programming language. They measure different things: people and projects.',
        },
        {
          branchId: 'b-other-meanings',
          followUpQueries: [],
          notes: 'One source is about the snake. The sources do not agree on one meaning of the question.',
        },
      ],
      claims: [
        {
          text: 'In an illustrative 2026 survey, 38% of 2,000 developers wrote Python code.',
          // The quote has no final period: the excerpt continues with " in the past year".
          quote: '38% of the 2,000 respondents reported that they wrote Python code',
          document: 'python-language-survey',
        },
        {
          text: 'A count of projects is one measure of the popularity of a language.',
          quote: 'A count of projects is one measure of popularity.',
          document: 'python-language-docs',
        },
        { text: SNAKE_LENGTH_CLAIM, quote: SNAKE_LENGTH_CLAIM, document: 'python-snake' },
      ],
      classifications: [
        { text: AMBIGUOUS_QUESTION, labels: INTENT_LABELS, decision: { label: 'lookup', score: 0.5, uncertain: true } },
        {
          text: 'Pythons are snakes without venom. The reticulated python grows to a length of more than 6 meters.',
          labels: ['relevant', 'irrelevant'],
          decision: { label: 'relevant', score: 0.5, uncertain: true },
        },
      ],
      judgments: [{ claim: SNAKE_LENGTH_CLAIM, passage: SNAKE_LENGTH_CLAIM, decision: { label: 'supports', score: 0.95 } }],
      scores: [
        {
          prompt: 'How important is the gap: the meaning of the word in the question?',
          candidate: 'rq-meaning',
          decision: { label: 'score', score: 1 },
        },
      ],
    },
    {
      id: 'insufficient-evidence',
      kind: 'insufficient_evidence',
      question: INSUFFICIENT_QUESTION,
      plan: {
        question: INSUFFICIENT_QUESTION,
        requiredQuestions: [{ id: 'rq-price-2030', text: INSUFFICIENT_QUESTION, importance: 1 }],
        branches: [
          {
            id: 'b-forecast',
            objective: 'Find a published price or a forecast for Qwen inference in 2030.',
            requiredQuestionIds: ['rq-price-2030'],
            queries: ['Qwen inference cost 2030', 'Qwen price forecast 2030'],
          },
        ],
      },
      analyses: [
        {
          branchId: 'b-forecast',
          followUpQueries: [],
          notes: 'No source states a price or a forecast for 2030. The only source lists rates that apply from an effective date.',
        },
      ],
      // No stored claim answers the question: the evidence is insufficient.
      claims: [],
      classifications: [{ text: INSUFFICIENT_QUESTION, labels: INTENT_LABELS, decision: { label: 'lookup', score: 0.8 } }],
      judgments: [
        {
          claim: 'Qwen inference will cost $0.20 per million input tokens in 2030.',
          passage: TOKEN_PRICING_SNIPPET,
          decision: { label: 'insufficient', score: 0.95 },
        },
      ],
      scores: [
        {
          prompt: 'How important is the gap: a price or a forecast for 2030?',
          candidate: INSUFFICIENT_QUESTION,
          decision: { label: 'score', score: 0.9 },
        },
      ],
    },
  ],
};
