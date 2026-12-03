import { JEV_GAPS, JEV_QUESTIONS, TOPICS } from '../spikes/lib/workloads';
import { INTENTS, type Complexity, type Intent, type RetrievalRoute } from '../../src/providers/decisions/types';
import { MODEGOLDEN, developmentTasks, jevState, modegolden, plannedJson, type GapRule, type Labeling, type ProvenanceKind, type QuestionReference, type SetBuilder } from './set';

/**
 * The labels of a question (its intent, its complexity and its retrieval route), of a classification by the names of
 * its labels, of a rating and of a gap. The labeling guide is in `README.md`. A `null` label is an exclusion, and
 * the entry of `why` at its place states the reason.
 */

const READ: Labeling = 'agent_reading';
const BUILT: Labeling = 'by_construction';
const KEY: Labeling = 'fixture_key';
const WORKLOADS = 'eval/spikes/lib/workloads.ts';
const MANIFEST = 'eval/manifests/development-v1.json';

interface Origin {
  readonly kind: ProvenanceKind;
  readonly file: string;
  readonly from: string;
  readonly labeling: Labeling;
}

/* 1. The intent, the complexity and the retrieval route of a question. */

interface IntentLabels {
  readonly intent: Intent | null;
  readonly complexity: Complexity | null;
  readonly route: RetrievalRoute | null;
  /** The rationale of each label, or the reason of each exclusion: the intent, the complexity, the route. */
  readonly why: readonly [string, string, string];
}

type Question = IntentLabels & Origin & { readonly question: string };

const EXPLAINS = 'The question asks for an explanation of a mechanism. It is a definition by one reading and an open analysis by another.';
const NAMED_SOURCE = 'The question names its source, and the answer is the content of that source.';
const LIST_OF_RULES = 'The answer is a list of the documentation. It is a lookup by one reading and an extraction by another.';

function questions(): Question[] {
  const authored: Origin = { kind: 'authored', file: '', from: 'authored for the set', labeling: READ };
  const workload = (from: string, labeling: Labeling = READ): Origin => ({ kind: 'fixture', file: WORKLOADS, from, labeling });
  const ask = (question: string, origin: Origin, intent: Intent | null, complexity: Complexity | null, route: RetrievalRoute | null, why: readonly [string, string, string]): Question => ({ question, intent, complexity, route, why, ...origin });
  const [economics, panel, cheaper, bucket] = JEV_QUESTIONS as [string, string, string, string];
  // A question of `TOPICS` by its text, so that a change of the order of the file changes no label.
  const topic = (question: string, intent: Intent | null, complexity: Complexity | null, route: RetrievalRoute | null, why: readonly [string, string, string]): Question => {
    const index = TOPICS.findIndex(([text]) => text === question);
    if (index < 0) throw new Error(`${WORKLOADS} has no topic with the question "${question}".`);
    return ask(question, workload(`${WORKLOADS}#/TOPICS/${index}/0`), intent, complexity, route, why);
  };
  const fixture = (caseId: string, intent: Intent | null, complexity: Complexity | null, route: RetrievalRoute | null, why: readonly [string, string, string], labeling: Labeling = READ): Question => {
    const found = modegolden().cases.find(({ id }) => id === caseId)!;
    return ask(found.question, { kind: 'fixture', file: MODEGOLDEN, from: `${MODEGOLDEN}#/cases/${caseId}/question`, labeling }, intent, complexity, route, why);
  };
  const smoke = jevState('live-intent');
  const smokeQuestion = smoke.state as { question: string };
  return [
    fixture('harbour-tide', 'lookup', 'moderate', 'search_fast', ['The fixture `modegolden` states the label lookup (0.92). The reading of the criteria agrees: the question asks for a time and for a fact of yes or no.', 'The question has two related facts, and some sources answer them.', 'A web search finds the tide table of the harbour office.'], KEY),
    fixture('northport-ferry-fares', 'comparison', 'moderate', 'search_fast', ['The fixture `modegolden` states the label comparison (0.85). The reading of the criteria agrees: the question asks which of two ferries is cheaper.', 'The question is one comparison that two fare pages answer.', 'A web search finds the fare pages of the ferry company.'], KEY),
    fixture('riverside-market', 'synthesis', 'moderate', 'search_fast', ['The fixture `modegolden` states the label synthesis (0.85). The reading of the criteria agrees with less confidence: the question asks how a market performed over a season and what is expected, from more than one report.', 'The question has a few related points (visits, sales and an expectation), and some sources answer them.', 'A web search finds the season reports of the market.'], KEY),
    fixture('alder-road-bridge', null, 'simple', 'search_fast', ['The fixture `modegolden` states extraction (0.9). By the criteria, the question asks for one figure, which is a lookup. The two readings disagree.', 'One figure states the whole answer.', 'A web search finds the register of the city.']),
    ask(economics, workload(`${WORKLOADS}#/JEV_QUESTIONS/0`), 'synthesis', 'complex', null, ['The question asks for an open-ended analysis of a change in an economy.', 'The analysis combines many sources and causes.', 'A reader can dispute whether a search in the fast mode finds the sources or the analysis needs the discovery of independent ones.']),
    ask(panel, workload(`${WORKLOADS}#/JEV_QUESTIONS/1`), 'lookup', 'simple', null, ['The question asks for one year: a specific fact.', 'One fact states the whole answer.', 'The fact is obscure. A reader can dispute whether a search in the fast mode finds its source.']),
    ask(cheaper, workload(`${WORKLOADS}#/JEV_QUESTIONS/2`), 'comparison', 'moderate', null, ['The question asks which of two offers is cheaper: a comparison of two options.', 'The question is one comparison that a calculation answers.', 'The question states both prices, so no route is clearly the one that it needs.']),
    ask(bucket, workload(`${WORKLOADS}#/JEV_QUESTIONS/3`), null, 'moderate', 'search_fast', [EXPLAINS, 'The answer has a few related points that some sources state.', 'A web search finds the pages that explain a token bucket.']),
    ask(smokeQuestion.question, { kind: 'live', file: smoke.file, from: `${smoke.from}/question`, labeling: READ }, null, 'moderate', 'search_fast', [EXPLAINS, 'The answer has a few related points (the measures) that some sources state.', 'A web search finds the pages of transit agencies that state the measures.']),
    topic('What does the Cerebras model page state about the qwen-3.8-27b price?', null, 'simple', 'extract', ['The question asks for one price of a named page. It is a lookup by one reading and an extraction from a known source by another.', 'One price states the whole answer.', NAMED_SOURCE]),
    topic('Which rate limits apply to qwen-3.8-27b on the Developer tier?', 'lookup', 'simple', 'search_fast', ['The question asks for the limits of one model on one tier: a specific fact.', 'One source states the whole answer.', 'A web search finds the documentation that states the limits.']),
    topic('How does the Cerebras API estimate token use for rate limiting?', null, 'simple', 'search_fast', [EXPLAINS, 'One page of the documentation states the whole answer.', 'A web search finds the page of the documentation.']),
    topic('What does the change log say about Qwen 3.8 27B on public endpoints?', 'extraction', 'moderate', 'extract', ['The answer is the entries of the change log about one model: structured data pulled from a known source.', 'Several entries of the change log state the answer.', NAMED_SOURCE]),
    topic('Which reasoning effort values does qwen-3.8-27b accept?', 'lookup', 'simple', 'search_fast', ['The question asks for the values that a parameter accepts: a specific fact.', 'One paragraph of the documentation states the whole answer.', 'A web search finds the documentation.']),
    topic('What are the strict mode schema rules for structured outputs?', null, 'moderate', 'search_fast', [LIST_OF_RULES, 'The answer has several rules from one page.', 'A web search finds the documentation.']),
    topic('Which JSON Schema keywords are unsupported in strict mode?', null, 'moderate', 'search_fast', ['The answer is a list of keywords of the documentation. It is a lookup by one reading and an extraction by another.', 'The answer has several groups of keywords from one page.', 'A web search finds the documentation.']),
    topic('What does the prompt caching guide say about cache hits?', null, 'moderate', 'extract', ['The question asks what a guide states. The answer is data pulled from a known source, and it is also a lookup of facts by another reading.', 'The answer has several points that the guide states.', NAMED_SOURCE]),
    topic('How are cached input tokens priced on Cerebras?', 'lookup', 'simple', 'search_fast', ['The question asks for one rule of pricing: a specific fact.', 'One paragraph states the whole answer.', 'A web search finds the documentation.']),
    topic('What limits does the TypeSafe models page list for Jev 1.14?', 'extraction', 'moderate', 'extract', ['The answer is a list of limits of a named page: structured data pulled from a known source.', 'The answer has several limits from one page.', NAMED_SOURCE]),
    topic('How does a request stay within both TypeSafe context limits?', null, 'simple', 'search_fast', [EXPLAINS, 'One page of the documentation states the whole answer.', 'A web search finds the documentation.']),
    topic('Which errors can the TypeSafe API return?', null, 'moderate', 'search_fast', ['The answer is a list of errors of the documentation. It is a lookup by one reading and an extraction by another.', 'The answer has several errors from one page.', 'A web search finds the documentation.']),
    topic('What are the three text question types of a System One model?', 'lookup', 'simple', 'search_fast', ['The question asks for a definition of the types of a model: a specific definition.', 'One page states the definition.', 'A web search finds the documentation.']),
    topic('When did API version 2 become the default?', 'lookup', 'simple', 'search_fast', ['The question asks for one date: a specific fact.', 'One sentence states the whole answer.', 'A web search finds the documentation.']),
    topic('What does the spec say about time to first useful finding?', null, 'moderate', 'extract', ['The question asks what a specification states. The answer is data pulled from a known source, and it is also a lookup of facts by another reading.', 'The answer has several measures that the specification states.', NAMED_SOURCE]),
    topic('Which reasoning effort and completion limits does section 5.1 propose?', 'extraction', 'moderate', 'extract', ['The answer is a table of a named section of the specification: structured data pulled from a known source.', 'The answer has several rows from one section.', NAMED_SOURCE]),
    topic('Which fields does a FindingCard contain?', 'lookup', 'simple', 'search_fast', ['The question asks for the fields of a record: a specific definition.', 'One sentence states the whole answer.', 'A web search finds the specification.']),
    topic('What is the difference between JSON mode and structured outputs?', null, 'simple', 'search_fast', ['The question asks for a difference between two modes: a comparison by one reading and a definition by another.', 'One comparison of two paragraphs states the whole answer.', 'A web search finds the documentation.']),
    ask('From the PostgreSQL documentation page on logical replication, list every restriction that it states.', authored, 'extraction', null, 'extract', ['The answer is a list of restrictions pulled from a named page: structured data from a known source.', 'One page states the answer, and the answer has several restrictions. A reader can dispute the number of points.', NAMED_SOURCE]),
    ask('List the fares of 2026 of the Northport ferries in a table: a single car ticket, a foot passenger and a return ticket for each route.', authored, 'extraction', 'moderate', 'extract', ['The answer is a table pulled from the fare pages: structured data from a known source.', 'The answer has several figures from two pages.', NAMED_SOURCE]),
    ask('Extract the names and the publication dates of every release of Bun that the release notes on bun.com/blog list for 2026.', authored, 'extraction', 'moderate', 'extract', ['The question asks to extract data from a named page.', 'The answer has several releases with two fields each.', NAMED_SOURCE]),
    ask('From the Wikipedia article on ACID, extract the names of the SQL databases that it says follow the ACID model.', authored, 'extraction', null, 'extract', ['The question asks to extract data from a named article.', 'One sentence states the answer as a short list. A reader can dispute whether a list is one fact or a few points.', NAMED_SOURCE]),
    ask('Extract the dependency versions of Bun v1.4.5 from its release notes into a table with one row per dependency.', authored, 'extraction', 'moderate', 'extract', ['The answer is a table pulled from the release notes: structured data from a known source.', 'The answer has several rows.', NAMED_SOURCE]),
    ask('What is the maximum permitted vehicle weight on the Alder Road bridge?', authored, 'lookup', 'simple', 'search_fast', ['The question asks for one figure: a specific fact.', 'One figure states the whole answer.', 'A web search finds the register of the city.']),
    ask('What time was high water at Harbour Point on 14 March 2026?', authored, 'lookup', 'simple', 'search_fast', ['The question asks for one time: a specific fact.', 'One figure states the whole answer.', 'A web search finds the tide table.']),
    ask('What was the price of a single car ticket on the Northport to Ellis Island car ferry in 2026?', authored, 'lookup', 'simple', 'search_fast', ['The question asks for one price: a specific fact.', 'One figure states the whole answer.', 'A web search finds the fare page.']),
    ask('What price does the Cerebras documentation state for a million input tokens of qwen-3.8-27b?', authored, null, 'simple', 'extract', ['The question asks for one price of a named documentation. It is a lookup by one reading and an extraction by another.', 'One figure states the whole answer.', NAMED_SOURCE]),
    ask('From the fares page of Northport Ferries, give the price of a foot passenger on the Cedar Key route.', authored, null, 'simple', 'extract', ['The question asks for one price of a named page. It is a lookup by one reading and an extraction by another.', 'One figure states the whole answer.', NAMED_SOURCE]),
    ask('Compare the weight limits of the Alder Road bridge and the Birch Lane bridge.', authored, 'comparison', 'moderate', 'search_fast', ['The question asks for a comparison of two bridges.', 'The question is one comparison that one register answers.', 'A web search finds the register of the city.']),
    ask('How many employees does the Northport ferry company have?', authored, 'lookup', 'simple', 'search_fast', ['The question asks for one figure: a specific fact.', 'One figure states the whole answer.', 'A web search finds the page of the company.']),
    ask('Analyze how the Digital Tenge of Kazakhstan, the digital euro of the Eurosystem and the e-CNY of China each distribute a retail central bank digital currency through intermediaries.', authored, 'synthesis', 'complex', 'search_deep', ['The question asks for an open-ended analysis that combines three projects.', 'The analysis combines many sources and perspectives.', 'The analysis needs the discovery of what three central banks reported.']),
    ask('Which of Django, FastAPI and Flask has the largest share among Python web developers in the surveys of 2025?', authored, 'comparison', null, 'search_deep', ['The question asks to compare three frameworks.', 'The answer is one comparison, and it needs the analysis of several surveys. A reader can dispute the two labels.', 'The comparison needs the discovery of independent surveys.']),
    ask('What have independent replications of the LK-99 superconductivity claim found?', authored, 'lookup', 'moderate', 'search_deep', ['The question asks for the findings: specific facts.', 'Several laboratories state the answer, one fact each.', 'The answer needs the discovery of what independent laboratories reported.']),
    ask('Which third parties have published measurements of the throughput of the System One API of TypeSafe?', authored, 'lookup', 'moderate', 'search_deep', ['The question asks who published measurements: specific facts.', 'Several third parties state the answer, one fact each.', 'The answer needs the discovery of what independent parties published.']),
    ask('Who manufactured the escalators of the Lisbon metro, and in which years were they installed?', authored, 'lookup', 'moderate', 'search_deep', ['The question asks for a name and for years: specific facts.', 'The answer has two related points that a source states.', 'The facts are niche. The search needs the discovery of a contemporaneous source.']),
    ask('Which studies by independent researchers compare the failure rate of solid-state batteries with that of lithium-ion batteries at low temperatures?', authored, 'lookup', 'moderate', 'search_deep', ['The question asks for the studies that state a fact: specific facts.', 'Several studies state the answer, one fact each.', 'The answer needs the discovery of independent studies.']),
    ask('What did the Court of Auditors of Portugal find about the cost overruns of the rail projects that it audited?', authored, 'lookup', 'moderate', 'search_deep', ['The question asks for the findings: specific facts.', 'The report states several findings.', 'The report is niche. The search needs its discovery.']),
    ask('Write a short report on how the Riverside farmers market performed in spring 2026, with the visits, the stall sales and the number of stalls.', authored, 'synthesis', null, null, ['The question asks for a report that combines three measures of a season.', 'Three reports state a few related points, and the report combines them. A reader can dispute the two labels.', 'A reader can dispute whether a fast search finds the reports or the analysis needs a deep search.']),
  ];
}

/** A task of the development manifest: the field and the digest of its text, and the labels of its question. The set states no text of a benchmark. */
interface DevelopmentLabels extends IntentLabels {
  readonly field: QuestionReference['field'];
  readonly digest: string;
}

const DEVELOPMENT: Readonly<Record<string, DevelopmentLabels>> = {
  'draco:0': { field: 'problem', digest: 'a3ebb3767495ce4ae54ceede450559e5fc4b6dc284dadaff81ce94654c040a06', intent: null, complexity: 'complex', route: 'search_deep', why: ['The question asks to analyze, to compare and then to evaluate methods. It is a comparison by one reading and an open analysis by another.', 'The analysis combines several methods, their assumptions and their adoption.', 'The evaluation needs the discovery of what journals published and of the rates of adoption.'] },
  'draco:1': { field: 'problem', digest: '29a1f275dbc016ef7b24a7dac4b4c42cdbbe37542d4134908cd0dc266c95eab6', intent: 'synthesis', complexity: 'complex', route: null, why: ['The question asks for an analysis of the strategy of a company from several financial facts.', 'The analysis combines many sources and causes.', 'The sources are the reports of one company. A reader can dispute whether a fast search finds them or the analysis is difficult enough for a deep search.'] },
  'draco:2': { field: 'problem', digest: '5ba932c22e2a55742b6ccc994b9aacfa51873d9a854d4996b1c29ed892dc48d2', intent: 'comparison', complexity: 'complex', route: null, why: ['The question asks to compare three machine tools on several criteria.', 'The analysis has many criteria and several perspectives.', 'The sources are the documentation of three vendors and the service infrastructure of a region. A reader can dispute the route.'] },
  'draco:3': { field: 'problem', digest: '8d1b4403df0b1343c8eb0e63fc69611d5ddbdebe46dae9bb2c2aa428e4e5899c', intent: 'synthesis', complexity: 'complex', route: null, why: ['The question asks for an analysis of the cash generation and of the capital structure of a company.', 'The analysis combines many sources and causes.', 'The sources are the reports of one company. A reader can dispute the route.'] },
  'draco:4': { field: 'problem', digest: '7e680ba2edf9dcc851f51519c007a198c3d7145a8df6ba87d0deb88e22bc12e9', intent: 'comparison', complexity: 'complex', route: null, why: ['The question asks to compare three models and frameworks for object detection.', 'The analysis has many criteria and several perspectives.', 'The sources are benchmarks and the documentation of vendors. A reader can dispute the route.'] },
  'draco:16': { field: 'problem', digest: '4767ffc2d660813c95a926b89567399d087474e6f80f5c4330b2132188a878dc', intent: 'lookup', complexity: 'moderate', route: 'search_deep', why: ['The question asks for the name of a firm and for a source: specific facts.', 'The answer has two related points: the name and a description of the design.', 'The fact is niche, and the question asks for a contemporaneous source. The search needs its discovery.'] },
  'draco:17': { field: 'problem', digest: '0895b47cff9e7736908ca70b7bcb916d5b59546e5216aac68a226a4e53369cc2', intent: 'synthesis', complexity: 'complex', route: 'search_deep', why: ['The question asks to research, to compare and then to synthesize findings.', 'The analysis combines many sources and perspectives.', 'The analysis needs the discovery of documented implementations and of studies of change management.'] },
  'draco:38': { field: 'problem', digest: 'c8686d2f0d15d0d617e69e0ca2b5f4a6984ebe065acb47b0be464158611bf3b8', intent: null, complexity: 'moderate', route: null, why: ['The question asks for a definition and for lists of criteria. It is a lookup by one reading and an extraction from the standards by another.', 'The answer has a definition and two lists of criteria.', 'The listing standards are a known source, and a search finds them. A reader can dispute whether the content must be extracted.'] },
  'researchrubrics:3': { field: 'prompt', digest: 'ee7628cb3df02f6f0301076a1c4f1e6a7ee73f1626770beb45d4d40017a0e019', intent: 'synthesis', complexity: 'complex', route: null, why: ['The question asks for an essay that analyzes a relation critically.', 'The analysis combines agricultural practices and the beliefs of an ancient religion.', 'A reader can dispute whether a fast search finds the sources or the subject is difficult enough for a deep search.'] },
  'researchrubrics:4': { field: 'prompt', digest: 'fca197885242e6347c29ddeefc91053b549a381984053d01f316b792510924a4', intent: 'synthesis', complexity: 'complex', route: null, why: ['The question asks for a technical report with recommendations.', 'The analysis combines many sources and causes.', 'A reader can dispute the route.'] },
  'researchrubrics:14': { field: 'prompt', digest: '3eafab26480d2d9060a5fc4f6821796f107f170b932b4fb52c6ecc8db5d5359a', intent: 'synthesis', complexity: 'complex', route: null, why: ['The question asks for a research paper with a history and a methodology.', 'The analysis combines many problems and sources.', 'A reader can dispute the route.'] },
  'researchrubrics:30': { field: 'prompt', digest: '121c447b348616b5f4f4aa573c7d97c3ef9cefdf4accd24bb797fc547f5e6550', intent: 'comparison', complexity: 'complex', route: 'search_deep', why: ['The question asks for the pros and the cons of two approaches of research.', 'The analysis has a literature review and several metrics.', 'The literature review needs the discovery of research papers.'] },
};

/* 2. A rating: how well a candidate meets a prompt. Each prompt states requirements that a reader can count. */

interface RatingRow {
  readonly prompt: string;
  readonly candidate: string;
  /** The number of the level, from 0 (Not at all) to 4 (Fully). */
  readonly level: number;
  readonly why: string;
  readonly origin: Origin;
}

const NUMBERS = 'Write the numbers from 1 to 6 in words, in order, one per line.';
const SEASONS = 'Name the four seasons, one per line.';
const TRAIN = 'Write a sentence of at most ten words that states the time of the next train.';
const DATE = 'Give a date in the format YYYY-MM-DD.';
const COLOUR = 'Write a sentence of at most six words that names a colour.';
const lines = (...words: string[]) => words.join('\n');

function ratingRows(): RatingRow[] {
  const AUTHORED: Origin = { kind: 'authored', file: '', from: 'authored for the set', labeling: BUILT };
  const authored = (prompt: string, candidate: string, level: number, why: string): RatingRow => ({ prompt, candidate, level, why, origin: AUTHORED });
  const smoke = jevState('live-rating');
  const { prompt, candidate } = smoke.state as { prompt: string; candidate: string };
  const sentence = (text: string, level: number, why: string): RatingRow => authored(prompt, text, level, why);
  return [
    { prompt, candidate, level: 4, why: 'The candidate is one clear sentence, and it states a fact.', origin: { kind: 'live', file: smoke.file, from: smoke.from, labeling: READ } },
    sentence('It might rain tomorrow.', 2, 'The candidate is one clear sentence, and it states a possibility and not a fact: one part of two.'),
    sentence('When does the train leave?', 2, 'The candidate is one clear sentence, and it is a question that states no fact: one part of two.'),
    sentence('the train noon leaves at', 0, 'The candidate is not a sentence, and it states no fact.'),
    authored(NUMBERS, lines('one', 'two', 'three', 'four', 'five', 'six'), 4, 'The candidate has the six numbers in words, in order, one per line.'),
    authored(NUMBERS, lines('one', 'two', 'three', 'four', 'five', 'seven'), 3, 'Five of the six numbers are right. The sixth is wrong.'),
    authored(NUMBERS, lines('one', 'two', 'three', 'four', 'five'), 3, 'Five of the six numbers are present, and one is absent.'),
    authored(NUMBERS, lines('one', 'two', 'three', 'seven', 'eight', 'nine'), 2, 'Three of the six numbers are right: about half of the request.'),
    authored(NUMBERS, 'three', 1, 'One of the six numbers is right: a small part of the request.'),
    authored(NUMBERS, 'Tuesday', 0, 'The candidate names no number of the list.'),
    authored(SEASONS, lines('spring', 'summer', 'autumn', 'winter'), 4, 'The candidate names the four seasons, one per line.'),
    authored(SEASONS, lines('spring', 'summer', 'winter'), 3, 'The candidate names three of the four seasons.'),
    authored(SEASONS, lines('spring', 'autumn'), 2, 'The candidate names two of the four seasons: about half of the request.'),
    authored(SEASONS, 'winter', 1, 'The candidate names one of the four seasons: a small part of the request.'),
    authored(SEASONS, 'Monday', 0, 'The candidate names no season.'),
    authored(TRAIN, 'The next train leaves at 12:05.', 4, 'The candidate is a sentence of seven words, and it states the time of the next train.'),
    authored(TRAIN, 'The next train leaves at 12:05 from platform 4, which is the platform next to the cafe at the east end of the station.', 2, 'The candidate states the time of the next train, and it has more than ten words: one part of two.'),
    authored(TRAIN, 'The next bus leaves at 12:05.', 2, 'The candidate is a sentence of six words, and it states the time of the next bus and not of the next train: one part of two.'),
    authored(DATE, '2026-11-29', 4, 'The candidate is a date in the stated format.'),
    authored(DATE, '29 November 2026', 2, 'The candidate is a date, and it is not in the stated format: one part of two.'),
    authored(DATE, 'Tuesday', 0, 'The candidate is a day of the week, and it is not a date in the stated format.'),
    authored(COLOUR, 'The door is red.', 4, 'The candidate is a sentence of four words, and it names a colour.'),
    authored(COLOUR, 'The door is red, and it has three panels.', 2, 'The candidate names a colour, and it has nine words: one part of two.'),
    authored(COLOUR, 'The door is large.', 2, 'The candidate is a sentence of four words, and it names no colour: one part of two.'),
  ];
}

/* 3. A gap: its importance for the question, and the novelty that closing it adds to the covered text. */

interface GapRow {
  readonly question: string;
  readonly covered: string;
  readonly gap: string;
  /** The number of the level, from 0 to 4. `null` is an exclusion. */
  readonly importance: number | null;
  readonly novelty: number | null;
  /** The rationale of the importance, and the rationale of the novelty, or the reason of an exclusion. */
  readonly why: readonly [string, string];
  readonly origin: Origin;
  /** The rule of the ranking for this gap, when a captured plan states the importance of the question. */
  readonly rule?: GapRule;
}

const ASKED_PART = 'The question has more than one asked part, and the gap is one of them. A material part of the answer is weak without it.';
const ONE_ASK = 'The question has one ask, and the gap is that ask. The main conclusion cannot stand without it.';
const NOTHING_COVERED = 'The covered text has nothing on the asked part. The evidence changes what the answer can state.';
const OTHER_SUBJECT = 'The covered text does not address the subject of the gap. The gap adds evidence that extends the answer.';
const FURTHER_ASPECT = 'The covered text states the subject, and the gap is one aspect of it that the evidence lacks.';

function gapRows(): GapRow[] {
  const { cases } = modegolden();
  const questionOf = (caseId: string) => cases.find(({ id }) => id === caseId)!.question;
  const fixtureCase = (caseId: string): Origin => ({ kind: 'fixture', file: MODEGOLDEN, from: `${MODEGOLDEN}#/cases/${caseId}/analyses`, labeling: READ });
  const SCENARIO: Origin = { kind: 'authored', file: MODEGOLDEN, from: 'authored for the set: a scenario on the documents of the fixture `modegolden`', labeling: BUILT };
  const T004: Origin = { kind: 'fixture', file: WORKLOADS, from: WORKLOADS, labeling: READ };
  const planRule = (caseId: string, index: number, state: GapRule['state']): GapRule => ({ planImportance: cases.find(({ id }) => id === caseId)!.requiredQuestions[index]!.importance, state, from: `${MODEGOLDEN}#/cases/${caseId}/plan/requiredQuestions/${index}/importance` });
  const gap = (question: string, covered: string, text: string, importance: number | null, novelty: number | null, why: readonly [string, string], origin: Origin, rule?: GapRule): GapRow => ({ question, covered, gap: text, importance, novelty, why, origin, ...(rule === undefined ? {} : { rule }) });
  const harbour = questionOf('harbour-tide');
  const alder = questionOf('alder-road-bridge');
  const northport = questionOf('northport-ferry-fares');
  const riverside = questionOf('riverside-market');
  const tide2025 = 'The tide table of 2025 gives the time of high water at Harbour Point on 14 March 2025: 12:05.';
  const tide2026 = 'The tide table of 2026 gives the time of high water at Harbour Point on 14 March 2026: 11:37. A notice of the dredging works states that the works do not change the tide times.';
  const register = 'The register of the Alder Road bridge states a maximum permitted vehicle weight of 18 tonnes.';
  const bothFares = 'A single car ticket costs 42 dollars on the route to Ellis Island and 35 dollars on the route to Cedar Key.';
  const t004Gap = (index: number): readonly [string, string, string] => JEV_GAPS[index]!;
  const [economics, panel, cheaper] = [t004Gap(0), t004Gap(1), t004Gap(2)];
  const QUESTION_OF_PLAN: Readonly<Record<string, string>> = { 'live-plan-single': 'What is the chemical symbol for gold?', 'live-plan': TOPICS[1]![0], 'live-plan-assumptions': 'How popular is Python?' };
  // A required question of a captured plan as a gap, when the run has no supported claim.
  const planned = (name: string, index: number, importance: number | null, why: readonly [string, string]): GapRow => {
    const plan = plannedJson(name);
    const stated = (plan.value as { requiredQuestions: { text: string; importance: number }[] }).requiredQuestions[index];
    if (stated === undefined) throw new Error(`${plan.file} states no required question ${index}.`);
    return gap(QUESTION_OF_PLAN[name]!, 'No supported claims yet.', stated.text, importance, 4, why, { kind: 'live', file: plan.file, from: `${plan.from} (requiredQuestions[${index}])`, labeling: READ }, { planImportance: stated.importance, state: 'missing', from: `${plan.file}#/requiredQuestions/${index}/importance` });
  };
  return [
    gap(harbour, tide2025, 'The time of high water at Harbour Point on 14 March 2026.', 3, 4, [ASKED_PART, NOTHING_COVERED], fixtureCase('harbour-tide'), planRule('harbour-tide', 0, 'partial')),
    gap(harbour, tide2026, 'The time of high water at Harbour Point on 14 March 2026.', 3, 0, [ASKED_PART, 'The covered text states the time of high water on 14 March 2026. The evidence that the run has already states the gap.'], SCENARIO, planRule('harbour-tide', 0, 'partial')),
    gap(harbour, tide2025, 'A notice of the dredging works at Harbour Point and its effect on the tide times.', 3, 4, [ASKED_PART, NOTHING_COVERED], fixtureCase('harbour-tide'), planRule('harbour-tide', 1, 'missing')),
    gap(harbour, tide2026, 'The time of low water at Harbour Point on 14 March 2026.', 1, 1, ['The question asks for the high water only. The low water is a detail that does not change the answer.', 'The tide table that the run has states the low water. The covered text lacks that detail of it.'], SCENARIO),
    gap(harbour, tide2026, 'The year in which the harbour office first published its tide tables.', 0, 3, ['The history of the tide tables is about another subject than a time of a tide. The answer is complete without it.', OTHER_SUBJECT], SCENARIO),
    gap(alder, 'The notice of the closure of the Alder Road bridge on 8 September 2026 and the diversion via the Birch Lane bridge.', 'The maximum permitted vehicle weight on the Alder Road bridge.', 4, 4, [ONE_ASK, NOTHING_COVERED], fixtureCase('alder-road-bridge'), planRule('alder-road-bridge', 0, 'missing')),
    gap(alder, register, 'The clearance above the carriageway of the Alder Road bridge.', 1, 2, ['The question asks for the weight limit only. The clearance is a nice-to-have detail about the same bridge.', FURTHER_ASPECT], SCENARIO),
    gap(alder, register, 'The number of employees of the city bridge authority.', 0, 3, ['The staff of the authority is about another subject than the weight limit. The answer is complete without it.', OTHER_SUBJECT], SCENARIO),
    gap(alder, register, 'Whether the weight limit changes during the inspection closure on 8 September 2026.', 2, 3, ['The question does not ask for the closure, and the weight limit does not depend on it. The gap strengthens the answer with a fact on the asked subject.', OTHER_SUBJECT], SCENARIO),
    gap(northport, 'A single car ticket on the Northport to Ellis Island car ferry costs 42 dollars.', 'The price of a single car ticket on the Northport to Cedar Key car ferry.', 4, 4, [ONE_ASK, NOTHING_COVERED], fixtureCase('northport-ferry-fares'), planRule('northport-ferry-fares', 0, 'partial')),
    gap(northport, 'The Northport ferry company began in 1911 and now runs two routes for cars and foot passengers.', 'The price of a single car ticket on each Northport ferry route.', 4, 4, [ONE_ASK, NOTHING_COVERED], fixtureCase('northport-ferry-fares'), planRule('northport-ferry-fares', 0, 'missing')),
    gap(northport, bothFares, 'The price that a foot passenger pays on the Ellis Island route.', 1, 2, ['The question asks for a car. The price for a foot passenger is a nice-to-have detail on the same subject.', FURTHER_ASPECT], SCENARIO),
    gap(northport, bothFares, 'The fare for vehicles longer than 6 metres on each route.', 1, 2, ['The question asks for a car. The fare for long vehicles is a nice-to-have detail on the same subject.', FURTHER_ASPECT], SCENARIO),
    gap(northport, bothFares, 'Whether the return tickets follow the same order of price as the single tickets.', 1, 2, ['The question asks for a single car ticket. The return tickets are a nice-to-have detail on the same subject.', FURTHER_ASPECT], SCENARIO),
    gap(riverside, 'The market counted 2,100 visits in April, 2,600 in May and 3,050 in June 2026. Stall sales were 18,400 dollars in April, 22,900 in May and 26,300 in June.', 'What the market manager expects for July 2026.', 3, 4, [ASKED_PART, NOTHING_COVERED], fixtureCase('riverside-market'), planRule('riverside-market', 0, 'partial')),
    gap(riverside, 'The market manager expects about 3,400 visits in July 2026.', 'The visits and the stall sales of the market in each month of spring 2026.', 3, 4, [ASKED_PART, NOTHING_COVERED], fixtureCase('riverside-market'), planRule('riverside-market', 0, 'partial')),
    gap(riverside, 'Visits and stall sales rose each month of spring 2026.', 'The exact visit count of each month of spring 2026.', 1, 1, ['The answer can state that the visits rose without the counts. The counts are a nice-to-have detail.', 'The covered text states the rise of the visits. The counts are a detail of it.'], SCENARIO),
    gap(riverside, 'Visits and stall sales rose each month of spring 2026. The market manager expects about 3,400 visits in July 2026.', 'The number of stalls in each month of spring 2026.', 1, 2, ['The question does not ask for the number of stalls. It is a nice-to-have detail on the asked subject.', FURTHER_ASPECT], SCENARIO),
    gap(riverside, 'The market counted 2,100 visits in April, 2,600 in May and 3,050 in June 2026. The market manager expects about 3,400 visits in July 2026.', 'The stall sales of the market in each month of spring 2026.', 3, 4, [ASKED_PART, NOTHING_COVERED], fixtureCase('riverside-market'), planRule('riverside-market', 0, 'partial')),
    gap(economics[0], economics[1], economics[2], 3, 3, ['The question asks how fast inference providers change the economics of deep research. The cost before the change is a fact that the analysis depends on, so a material part of the answer is weak without it.', OTHER_SUBJECT], { ...T004, from: `${WORKLOADS}#/JEV_GAPS/0` }),
    gap(panel[0], panel[1], panel[2], 0, null, ['The gap is about queue times of inference providers, and the question asks for a year of a photovoltaic panel. The answer is complete without it.', 'A reader can dispute whether the gap is one aspect that the evidence lacks (2) or evidence that the run does not have (3).'], { ...T004, from: `${WORKLOADS}#/JEV_GAPS/1` }),
    gap(cheaper[0], cheaper[1], cheaper[2], null, 1, ['A reader can dispute whether the confirmation of a request limit is not needed (0) or a nice-to-have detail (1).', 'The covered text states the request limit. A confirmation of it is a detail of what the evidence states.'], { ...T004, from: `${WORKLOADS}#/JEV_GAPS/2` }),
    planned('live-plan-single', 0, 4, [ONE_ASK, NOTHING_COVERED]),
    planned('live-plan', 0, 3, ['The question asks for the rate limits, and the asked fact depends on the platform that offers the tier. A material part of the answer is weak without it.', NOTHING_COVERED]),
    planned('live-plan', 1, 4, [ONE_ASK, NOTHING_COVERED]),
    planned('live-plan', 2, 3, ['The question asks for the limits of a tier, and the asked fact depends on what the tier is on that platform. A material part of the answer is weak without it.', NOTHING_COVERED]),
    planned('live-plan', 3, 2, ['The question does not ask for discrepancies and changes, and the asked fact does not depend on them. The gap strengthens the answer.', NOTHING_COVERED]),
    planned('live-plan-assumptions', 0, 3, ['The question asks how popular a language is, and the asked fact depends on the rankings. A material part of the answer is weak without it.', NOTHING_COVERED]),
    planned('live-plan-assumptions', 1, 3, ['The question asks how popular a language is, and the asked fact depends on the trend of the popularity. A material part of the answer is weak without it.', NOTHING_COVERED]),
    planned('live-plan-assumptions', 2, 3, ['The question asks how popular a language is, and the asked fact depends on the domains of adoption. A material part of the answer is weak without it.', NOTHING_COVERED]),
    planned('live-plan-assumptions', 3, 2, ['The question does not ask for counter-evidence, and the asked fact does not depend on it. The gap strengthens the answer.', NOTHING_COVERED]),
    planned('live-plan-assumptions', 4, null, ['A reader can dispute whether metrics of usage are a fact that the popularity depends on (3) or a fact that strengthens the answer (2).', NOTHING_COVERED]),
  ];
}

/** The batches of the gaps: the name, the first row and the row after the last one. */
const GAP_BATCHES: readonly (readonly [string, number, number])[] = [
  ['gaps-harbour-alder', 0, 9],
  ['gaps-northport-riverside', 9, 19],
  ['gaps-t004', 19, 22],
  ['gaps-plans', 22, 32],
];

export function addDecisionLabels(builder: SetBuilder): void {
  const label = (decisionType: 'intent' | 'complexity' | 'retrieval_route' | 'classification', group: string, value: string | null, why: string, origin: Origin): void => {
    const provenance = { kind: origin.kind, from: origin.from, labeling: origin.labeling };
    if (value === null) builder.exclude(decisionType, group, 0, why);
    else builder.item(decisionType, group, 0, value, why, provenance);
  };

  // 1. The intent, the complexity and the route of each question. The classification reads the intent of the same
  // question by the names of the labels alone.
  questions().forEach((entry, index) => {
    const files = entry.file === '' ? [] : [entry.file];
    const group = builder.group(`intent-${index}`, 'classifyIntent', { question: entry.question }, files);
    label('intent', group, entry.intent, entry.why[0], entry);
    label('complexity', group, entry.complexity, entry.why[1], entry);
    label('retrieval_route', group, entry.route, entry.why[2], entry);
    label('classification', builder.group(`classify-${index}`, 'classify', { text: entry.question, labels: INTENTS }, files), entry.intent, entry.why[0], entry);
  });
  for (const task of developmentTasks()) {
    const key = `${task.benchmark}:${task.row}`;
    const labels = DEVELOPMENT[key];
    if (labels === undefined) throw new Error(`The label file states no labels for the task ${key} of the development manifest.`);
    // The builder needs no dataset. When the cache of the datasets exists, it gives the digest of the text, which must be the stated one.
    const { text, ...stated } = task;
    const statedDigest = stated.questionSha256 === '' ? labels.digest : stated.questionSha256;
    if (statedDigest !== labels.digest || (text !== undefined && stated.field !== labels.field)) throw new Error(`The text of the task ${key} in the cache of the datasets is not the text whose digest and field the label file states.`);
    const reference: QuestionReference = { ...stated, field: labels.field, questionSha256: labels.digest };
    const origin: Origin = { kind: 'fixture', file: MANIFEST, from: `${MANIFEST}#/benchmarks/${task.benchmark} (row ${task.row})`, labeling: READ };
    const group = builder.referenced(`intent-dev-${task.benchmark}-${task.row}`, 'classifyIntent', reference, MANIFEST);
    label('intent', group, labels.intent, labels.why[0], origin);
    label('complexity', group, labels.complexity, labels.why[1], origin);
    label('retrieval_route', group, labels.route, labels.why[2], origin);
    label('classification', builder.referenced(`classify-dev-${task.benchmark}-${task.row}`, 'classify', reference, MANIFEST, { labels: INTENTS }), labels.intent, labels.why[0], origin);
  }

  // 2. A rating. Each group is one call, so the same answers give the latency of a call of one item.
  ratingRows().forEach((entry, index) => {
    const group = builder.group(`rating-${index}`, 'score', { prompt: entry.prompt, candidate: entry.candidate }, entry.origin.file === '' ? [] : [entry.origin.file]);
    builder.item('rating', group, 0, entry.level, entry.why, { kind: entry.origin.kind, from: entry.origin.from, labeling: entry.origin.labeling });
  });

  // 3. The gaps, in batches. Each batch has a group of one gap that measures the latency of a call of one item.
  const rows = gapRows();
  if (rows.length !== GAP_BATCHES.at(-1)![2]) throw new Error(`The label file states ${rows.length} gaps, and the batches end at ${GAP_BATCHES.at(-1)![2]}.`);
  for (const [name, first, end] of GAP_BATCHES) {
    const batch = rows.slice(first, end);
    if (batch.length === 0) throw new Error(`The batch "${name}" has no gap.`);
    const input = (part: readonly GapRow[]) => part.map(({ question, covered, gap }) => ({ question, covered, gap }));
    const files = [...new Set(batch.map(({ origin }) => origin.file))];
    const add = (group: string, part: readonly GapRow[]): void => {
      part.forEach((entry, slot) => {
        const provenance = { kind: entry.origin.kind, from: entry.origin.from, labeling: entry.origin.labeling };
        if (entry.importance === null) builder.exclude('gap_importance', group, slot, entry.why[0]);
        else builder.item('gap_importance', group, slot, entry.importance, entry.why[0], provenance, entry.rule);
        if (entry.novelty === null) builder.exclude('expected_novelty', group, slot, entry.why[1]);
        else builder.item('expected_novelty', group, slot, entry.novelty, entry.why[1], provenance, entry.rule);
      });
    };
    add(builder.group(name, 'scoreGaps', input(batch), files), batch);
    add(builder.latency(`${name}-single`, 'scoreGaps', input(batch.slice(0, 1)), name, files), batch.slice(0, 1));
  }
}
