import { JEV_CLAIMS, TOPICS } from '../spikes/lib/workloads';
import type { Relation } from '../../src/providers/decisions/types';
import {
  MODEGOLDEN,
  extractedPage,
  jevState,
  modegolden,
  plannedJson,
  searchResults,
  type Labeling,
  type ProvenanceKind,
  type SetBuilder,
} from './set';

/**
 * The labels of a claim and a passage: the relation of the passage to the claim (`judgeClaims`) and the entailment of
 * the statement by the passage (`checkCitations`). Each pair goes to a group of each method, so the two questions are
 * measured on the same pairs. The criteria are those of `src/providers/jev/questions.ts`:
 * - supports: "The passage states or directly implies every part of the claim".
 * - contradicts: "The passage states a different value, date or fact for the same point".
 * - insufficient: "The passage lacks a needed part of the claim or is irrelevant".
 *
 * The label of the entailment is `entailed` for a pair that supports and `not_entailed` for every other pair. A label
 * of `supports` is by reading, or by a key of a fixture. A label of `contradicts` is by construction where the claim
 * changes one number, one date or one fact of a statement that the passage makes. A rule in code finds a change of
 * digits, so the batches also contain changes of a number in words and changes of a fact, which no rule finds.
 */

/** One labeled pair: `[claim, relation, rationale, labeling]`. The passage and the provenance come from the section. */
type Row = readonly [claim: string, relation: Relation, why: string, labeling: Labeling];

interface Pair {
  readonly claim: string;
  readonly passage: string;
  readonly relation: Relation;
  readonly why: string;
  readonly labeling: Labeling;
  readonly kind: ProvenanceKind;
  /** The file of the evidence of the pair, relative to the root of the repository. */
  readonly file: string;
  /** The origin of the passage, with the place of the claim when a fixture states it. */
  readonly from: string;
  /** The pair has a label for the entailment and no label for the relation. */
  readonly relationUnlabeled?: true;
}

/** The largest number of pairs, and of characters of passages, in one call of a batch. */
const BATCH_PAIRS = 12;
const BATCH_CHARS = 24_000;

/** `text` with one number, date or word changed. The function stops when `text` does not contain `from`. */
function changed(text: string, from: string, to: string): string {
  if (!text.includes(from)) throw new Error(`"${text}" does not contain "${from}".`);
  return text.replace(from, to);
}

const on = (passage: string, kind: ProvenanceKind, file: string, from: string, rows: readonly Row[]): Pair[] =>
  rows.map(([claim, relation, why, labeling]) => ({ claim, passage, relation, why, labeling, kind, file, from }));

const SUPPORT: Labeling = 'agent_reading';
const BUILT: Labeling = 'by_construction';

/* 1. The fixture `modegolden`: twelve invented documents, with the claims of its cases. */

function fixturePairs(): Pair[] {
  const { documents, cases } = modegolden();
  const document = (id: string) => documents.find(({ id: found }) => found === id)!;
  const claimOf = (caseId: string, index = 0): string => cases.find(({ id }) => id === caseId)!.claims[index]!.text;
  const tide = claimOf('harbour-tide');
  const weight = claimOf('alder-road-bridge');
  const ellis = claimOf('northport-ferry-fares', 0);
  const cedar = claimOf('northport-ferry-fares', 1);
  const visits = claimOf('riverside-market', 0);
  const sales = claimOf('riverside-market', 1);
  const outlook = claimOf('riverside-market', 2);
  const KEY: Labeling = 'fixture_key';
  const inDocument = (id: string, rows: readonly Row[]) => on(document(id).content, 'fixture', MODEGOLDEN, document(id).from, rows);
  return [
    ...inDocument('harbour-tide-table-2026', [
      [tide, 'supports', 'The passage states "high water at 11:37" for 14 March 2026. The key of the fixture names the answer "11:37".', KEY],
      [changed(tide, '11:37', '12:05'), 'contradicts', 'The passage states 11:37 for 14 March 2026, and the claim states 12:05.', BUILT],
      ['Strong winds can move the tide times by up to 20 minutes.', 'supports', 'The passage states the same sentence.', SUPPORT],
      ['The harbour office publishes the tide table one week before the month.', 'contradicts', 'The passage states that the harbour office publishes the table in the month before.', SUPPORT],
      ['Low water on 14 March 2026 is at 18:34.', 'contradicts', 'The passage states low water at 17:52 on 14 March 2026. 18:34 is the time of 15 March.', BUILT],
    ]),
    ...inDocument('alder-road-bridge-register', [
      [weight, 'supports', 'The passage states "The maximum permitted vehicle weight is 18 tonnes". The key of the fixture names the answer "18 tonnes".', KEY],
      [changed(weight, '18 tonnes', '40 tonnes'), 'contradicts', 'The passage states 18 tonnes, and the claim states 40 tonnes.', BUILT],
      [cedar, 'insufficient', 'The passage is about a bridge, and it is irrelevant to the claim about a ferry fare.', BUILT],
      ['The last structural inspection of the Alder Road bridge, in May 2025, found a defect.', 'contradicts', 'The passage states that the inspection found no defect.', BUILT],
      ['The register has an entry for the clearance above the carriageway of the Alder Road bridge.', 'contradicts', 'The passage states that the record has no entry for the clearance.', BUILT],
    ]),
    ...inDocument('alder-road-bridge-notice', [
      [weight, 'insufficient', 'The passage states a closure for an inspection, and no weight limit.', SUPPORT],
      ['The Alder Road bridge is open to vehicles on 8 September 2026.', 'contradicts', 'The passage states that the bridge is closed to vehicles on that date.', BUILT],
      ['The closure of the Alder Road bridge on 8 September 2026 ends at 08:00.', 'contradicts', 'The passage states that the closure ends at 18:00.', BUILT],
      ['The diversion for vehicles uses the Birch Lane bridge.', 'supports', 'The passage states the same sentence.', SUPPORT],
    ]),
    ...inDocument('birch-lane-bridge-register', [
      [weight, 'insufficient', 'The passage states the weight limit of another bridge, the Birch Lane bridge.', SUPPORT],
      ['The Birch Lane bridge has a clearance of 5.0 metres above the carriageway.', 'supports', 'The passage states "The clearance above the carriageway is 5.0 metres."', SUPPORT],
      ['The Birch Lane bridge carries one lane of traffic.', 'contradicts', 'The passage states that the bridge carries two lanes of traffic.', BUILT],
    ]),
    ...inDocument('northport-ellis-ferry-fares', [
      [ellis, 'supports', 'The passage states "A single car ticket on the Northport to Ellis Island car ferry costs 42 dollars". The key of the fixture names the answer "42 dollars".', KEY],
      [changed(ellis, '42 dollars', '35 dollars'), 'contradicts', 'The passage states 42 dollars, and the claim states 35 dollars.', BUILT],
      ['A foot passenger pays 8 dollars on the Northport to Ellis Island ferry.', 'contradicts', 'The passage states that a foot passenger pays 9 dollars on that route.', BUILT],
      ['Vehicles longer than 6 metres pay twice the car fare on the Northport to Ellis Island route.', 'supports', 'The passage states that vehicles longer than 6 metres pay twice the car fare.', SUPPORT],
    ]),
    ...inDocument('northport-cedar-ferry-fares', [
      [cedar, 'supports', 'The passage states "A single car ticket on the Northport to Cedar Key car ferry costs 35 dollars". The key of the fixture names the answer "35 dollars".', KEY],
      [changed(cedar, '35 dollars', '42 dollars'), 'contradicts', 'The passage states 35 dollars, and the claim states 42 dollars.', BUILT],
      ['A return ticket costs 76 dollars per car on the route to Cedar Key.', 'contradicts', 'The passage states that a return ticket costs 64 dollars per car on that route.', BUILT],
    ]),
    ...inDocument('northport-ferry-history', [
      [ellis, 'insufficient', 'The passage states the history of the company, and no fare.', SUPPORT],
      ['The Northport ferry company has 140 employees.', 'supports', 'The passage states the same fact.', SUPPORT],
    ]),
    ...inDocument('riverside-market-visits', [
      [visits, 'supports', 'The passage states the counts of 2,100, 2,600 and 3,050 visits. The key of the fixture names the same answers.', KEY],
      [changed(visits, '3,050', '3,500'), 'contradicts', 'The passage states 3,050 visits in June, and the claim states 3,500.', BUILT],
      [outlook, 'insufficient', 'The passage states the visits of spring 2026, and no expectation for July.', SUPPORT],
      ['The market counted fewer visits in June 2026 than in May 2026.', 'contradicts', 'The passage states 2,600 visits in May and 3,050 in June.', SUPPORT],
    ]),
    ...inDocument('riverside-market-sales', [
      [sales, 'supports', 'The passage states the stall sales of 18,400, 22,900 and 26,300 dollars. The key of the fixture names the same answers.', KEY],
      [changed(sales, '26,300', '26,800'), 'contradicts', 'The passage states 26,300 dollars in June, and the claim states 26,800.', BUILT],
      ['The number of stalls fell from April to June 2026.', 'contradicts', 'The passage states that the number of stalls rose from 34 in April to 41 in June.', SUPPORT],
    ]),
    ...inDocument('riverside-market-outlook', [
      [outlook, 'supports', 'The passage states "The market manager expects about 3,400 visits in July 2026". The key of the fixture names the answer "3,400 visits".', KEY],
      [changed(outlook, '3,400', '4,300'), 'contradicts', 'The passage states about 3,400 visits, and the claim states 4,300.', BUILT],
    ]),
    ...inDocument('riverside-park-events', [
      [tide, 'insufficient', 'The passage is about events at a park, and it is irrelevant to the claim about a tide.', BUILT],
      [sales, 'insufficient', 'The passage states the visitors of a cinema, and no stall sales.', SUPPORT],
      ['The park hosted an open-air cinema on 12 April 2026.', 'contradicts', 'The passage states a tree-planting day on 12 April and the cinema on 30 May.', BUILT],
    ]),
  ];
}

/* 2. The workloads of T004 (public documentation passages) and the recorded calls of the live smoke of T034. */

function workloadPairs(): Pair[] {
  const WORKLOADS = 'eval/spikes/lib/workloads.ts';
  const WHY = [
    'The passage states the price of $0.99 per million input tokens and $1.49 per million output tokens.',
    'The passage states a context window of 128K tokens for paid tiers, and the claim states 256K tokens.',
    'The passage states that Jev 1.14 does not natively accept audio or video.',
    'The passage states a guaranteed TTL of 5 minutes. Caches may persist up to 1 hour without a guarantee.',
  ];
  return JEV_CLAIMS.map(([claim, passage], index): Pair => ({
    claim,
    passage,
    relation: index === 0 ? 'supports' : 'contradicts',
    why: WHY[index]!,
    labeling: index === 0 ? SUPPORT : BUILT,
    kind: 'fixture',
    file: WORKLOADS,
    from: `${WORKLOADS}#/JEV_CLAIMS/${index}`,
  }));
}

/** The paragraphs of a recorded page, by the blank lines that separate them. */
function paragraphs(content: string): readonly string[] {
  return content.split(/\n\s*\n/).map((paragraph) => paragraph.trim()).filter((paragraph) => paragraph !== '');
}

type SmokeItem = { readonly claim?: string; readonly statement: string; readonly passage: string };
const smokeItems = (name: string) => (jevState(name).state as { items: SmokeItem[] }).items;
const smokeItem = (name: string) => jevState(name).state as SmokeItem;

function smokePairs(): { pairs: Pair[]; citationsOnly: Pair[] } {
  const recorded = (name: string, path: string): Pick<Pair, 'kind' | 'file' | 'from'> => ({ kind: 'live', file: jevState(name).file, from: `${jevState(name).from}${path}` });
  const pairOf = (item: SmokeItem, relation: Relation, why: string, labeling: Labeling, name: string, path: string): Pair => ({
    claim: (item.claim ?? item.statement)!,
    passage: item.passage,
    relation,
    why,
    labeling,
    ...recorded(name, path),
  });
  const [reliable, weighted, lisbon] = smokeItems('live-citations');
  const [, limit, tower] = smokeItems('live-claims');
  return {
    pairs: [
      pairOf(reliable!, 'supports', 'The passage states the same sentence.', SUPPORT, 'live-citations', '/items/0'),
      pairOf(weighted!, 'contradicts', 'The passage states a weight of 60 percent for on-time performance, and the statement states 70 percent.', BUILT, 'live-citations', '/items/1'),
      pairOf(lisbon!, 'insufficient', 'The passage is about the weather in Lisbon, and it is irrelevant to the statement.', SUPPORT, 'live-citations', '/items/2'),
      pairOf(smokeItem('live-citation'), 'supports', 'The passage states the same sentence.', SUPPORT, 'live-citation', ''),
      pairOf(smokeItem('live-citation-long'), 'supports', 'Item (1.4) of the passage states "The workshop starts at 10:00 on Tuesday."', SUPPORT, 'live-citation-long', ''),
      pairOf(
        smokeItem('live-citation-non-ascii'),
        'supports',
        'The passage states, in Chinese, an interval of ten minutes and of fifteen minutes on weekends. The statement says fifteen minutes on weekends.',
        SUPPORT,
        'live-citation-non-ascii',
        '',
      ),
      pairOf(limit!, 'contradicts', 'The passage states that the service accepts 600 requests per minute on the paid tier, and the claim states 300.', BUILT, 'live-claims', '/items/1'),
      pairOf(tower!, 'insufficient', 'The passage is about a tower, and it is irrelevant to the claim about a bridge.', SUPPORT, 'live-claims', '/items/2'),
    ],
    citationsOnly: [
      pairOf(
        smokeItem('live-citation-digits'),
        'contradicts',
        'Row 5 of the table lists 1757 and 27.4 percent. The table does not state that row 5 lists the value 31.',
        SUPPORT,
        'live-citation-digits',
        '',
      ) as Pair & { relationUnlabeled: true },
    ].map((pair) => ({ ...pair, relationUnlabeled: true as const })),
  };
}

/* 3. The claims that the research model stated in the recorded live extraction of T018, against the passage. */

function extractionPairs(): Pair[] {
  const passage = TOPICS[1]![1].join(' ');
  const { value, file } = plannedJson('live-extract');
  const stated = (value as { claims: { text: string; quote: string }[] }).claims;
  // The research model wrote "do not" where the passage states "don't", so the check compares that contraction only.
  const expanded = (text: string) => text.replaceAll("don't", 'do not');
  for (const { quote } of stated) if (!expanded(passage).includes(expanded(quote))) throw new Error(`The passage does not contain the quote "${quote}" of the fixture.`);
  const [uncached, total, requests, hourly] = stated.map(({ text }) => text) as [string, string, string, string];
  const from = (index: number): string => `${file}#/response/body (claims[${index}].text)`;
  return [
    ...on(passage, 'live', file, from(0), [[uncached, 'supports', 'The passage states "qwen-3.8-27b has 150K uncached tokens per minute" on the Developer tier.', SUPPORT]]),
    ...on(passage, 'live', file, from(1), [[total, 'supports', 'The passage states "750K total tokens per minute" for qwen-3.8-27b on the Developer tier.', SUPPORT]]),
    ...on(passage, 'live', file, from(2), [[requests, 'supports', 'The passage states "300 requests per minute" for qwen-3.8-27b on the Developer tier.', SUPPORT]]),
    ...on(passage, 'live', file, from(3), [[hourly, 'supports', 'The passage states "Hourly and daily restrictions don\'t apply to Developer tier users."', SUPPORT]]),
    ...on(passage, 'live', file, from(0), [
      [changed(uncached, '150K', '450K'), 'contradicts', 'The passage states 150K uncached tokens per minute, and the claim states 450K.', BUILT],
      [changed(uncached, '150K uncached tokens', '750K uncached tokens'), 'contradicts', 'The passage states 750K as the limit of total tokens, and 150K as the limit of uncached tokens.', BUILT],
    ]),
    ...on(passage, 'live', file, from(2), [[changed(requests, 'per minute', 'per second'), 'contradicts', 'The passage states 300 requests per minute, and the claim states per second.', BUILT]]),
    ...on(passage, 'live', file, from(3), [[changed(hourly, 'do not apply', 'apply'), 'contradicts', 'The passage states that the restrictions do not apply, and the claim states that they apply.', BUILT]]),
  ];
}

/* 4. Recorded live pages of T021: the article of Wikipedia on ACID, the chapter 29 of PostgreSQL, and the page of IANA. */

function pagePairs(): Pair[] {
  const acid = extractedPage('wiki/ACID');
  const at = (page: { from: string }, paragraph?: number): string => `${page.from}${paragraph === undefined ? '' : ` (paragraph ${paragraph})`}`;
  const A = (paragraph: number, rows: readonly Row[]) => on(paragraphs(acid.content)[paragraph]!, 'live', acid.file, at(acid, paragraph), rows);
  const pg = extractedPage('logical-replication.html');
  const P = (paragraph: number, rows: readonly Row[]) => on(paragraphs(pg.content)[paragraph]!, 'live', pg.file, at(pg, paragraph), rows);
  const iana = extractedPage('domains/example');
  return [
    ...A(2, [
      ['ACID is a set of properties of database transactions.', 'supports', 'The passage states that ACID is a set of properties of database transactions.', SUPPORT],
      ['ACID is a set of properties of network protocols.', 'contradicts', 'The passage states that ACID is a set of properties of database transactions.', BUILT],
    ]),
    ...A(3, [
      ['Andreas Reuter and Theo Härder coined the acronym ACID in 1983.', 'supports', 'The passage states the same fact.', SUPPORT],
      [changed('Andreas Reuter and Theo Härder coined the acronym ACID in 1983.', '1983', '1985'), 'contradicts', 'The passage states 1983, and the claim states 1985.', BUILT],
      ['Jim Gray named atomicity, consistency and durability, but not isolation.', 'supports', 'The passage states the same fact.', SUPPORT],
      ['Jim Gray named all four properties, including isolation.', 'contradicts', 'The passage states that Jim Gray named three properties "but not isolation".', BUILT],
      ['Jim Gray coined the acronym ACID.', 'contradicts', 'The passage states that Andreas Reuter and Theo Härder coined the acronym.', BUILT],
    ]),
    ...A(4, [
      ['The IBM Information Management System supported ACID transactions as early as 1973.', 'supports', 'The passage states the same fact.', SUPPORT],
      ['The acronym ACID was created in 1973.', 'contradicts', 'The passage states that the acronym was created later than 1973.', BUILT],
    ]),
    ...A(5, [
      ['SQL databases such as MySQL and PostgreSQL follow the ACID model.', 'supports', 'The passage states that SQL databases like MySQL and PostgreSQL are structured over the ACID model.', SUPPORT],
      ['DynamoDB uses the BASE architecture.', 'supports', 'The passage states that NoSQL databases like DynamoDB use the BASE architecture.', SUPPORT],
      ['A database can be both ACID and BASE at the same time.', 'contradicts', 'The passage states that a database cannot be both.', BUILT],
    ]),
    ...A(12, [
      ['If a statement of a transaction fails, the entire transaction fails.', 'supports', 'The passage states that the entire transaction fails when one of its statements fails.', SUPPORT],
      ['When a statement of a transaction fails, the other statements still take effect.', 'contradicts', 'The passage states that the database is left unchanged.', BUILT],
      ['A failed transaction is retried three times.', 'insufficient', 'The passage states no retry.', BUILT],
    ]),
    ...A(16, [
      ['Referential integrity is an example of a database invariant.', 'supports', 'The passage states the same sentence.', SUPPORT],
      ['A trigger is one of the rules that a value written to the database must satisfy.', 'supports', 'The passage states that written data must be valid according to all defined rules, including triggers.', SUPPORT],
    ]),
    ...A(20, [
      ['Isolation ensures that concurrent execution of transactions leaves the database in the same state as sequential execution.', 'supports', 'The passage states the same fact.', SUPPORT],
      ['Isolation ensures that concurrent transactions never run at the same time.', 'contradicts', 'The passage states that transactions are often executed concurrently, and that isolation gives the state of sequential execution.', BUILT],
    ]),
    ...A(24, [['Once a transaction has been committed, it remains committed even in the case of a system failure.', 'supports', 'The passage states the same fact.', SUPPORT]]),
    ...A(33, [
      ['A monetary transfer from account A to account B consists of two operations.', 'supports', 'The passage states that the transfer consists of two operations.', SUPPORT],
      [changed('A monetary transfer from account A to account B consists of two operations.', 'two', 'three'), 'contradicts', 'The passage states two operations.', BUILT],
    ]),
    ...A(36, [
      ['In the example, the validation check shows that A + B = 90.', 'supports', 'The passage states that a validation check will show that A + B = 90.', SUPPORT],
      [changed('In the example, the validation check shows that A + B = 90.', '90', '80'), 'contradicts', 'The passage states A + B = 90, and the claim states 80.', BUILT],
      ['In the example, the name of the table is acidtest.', 'insufficient', 'The passage states no name of a table.', BUILT],
    ]),
    ...A(50, [
      ['When power fails, the changes of the transaction are lost.', 'supports', 'The passage states "Power fails and the changes are lost".', SUPPORT],
      ['When power fails, the user is told that the transaction failed.', 'contradicts', 'The passage states that the user is told that the transaction was a success.', BUILT],
    ]),
    ...A(53, [
      ['There are two popular families of techniques: write-ahead logging and shadow paging.', 'supports', 'The passage states the same sentence.', SUPPORT],
      ['There are three popular families of techniques, and two-phase commit is one of them.', 'contradicts', 'The passage states that there are two families: write-ahead logging and shadow paging.', BUILT],
    ]),
    ...A(61, [
      ['In the first phase, the coordinator interrogates the other nodes.', 'supports', 'The passage states that the coordinator interrogates the other nodes in the first phase.', SUPPORT],
      ['The two-phase commit protocol provides durability for distributed transactions.', 'contradicts', 'The passage states that the two-phase commit protocol provides atomicity.', BUILT],
      ['The coordinator waits 30 seconds for the replies of the participants.', 'insufficient', 'The passage states no duration.', BUILT],
    ]),
    // A statement that a passage of another subject does not support.
    ...A(20, [['Referential integrity is an example of a database invariant.', 'insufficient', 'The passage is about isolation, and it states no database invariant.', BUILT]]),
    ...A(24, [['There are two popular families of techniques: write-ahead logging and shadow paging.', 'insufficient', 'The passage is about durability, and it states no technique.', BUILT]]),
    ...A(16, [['A monetary transfer from account A to account B consists of two operations.', 'insufficient', 'The passage is about consistency, and it states no transfer.', BUILT]]),
    ...P(7, [
      ['Physical replication uses exact block addresses and byte-by-byte replication.', 'supports', 'The passage states that physical replication uses exact block addresses and byte-by-byte replication.', SUPPORT],
      ['Logical replication uses exact block addresses and byte-by-byte replication.', 'contradicts', 'The passage states that physical replication uses exact block addresses, in contrast to logical replication.', BUILT],
      ['PostgreSQL supports logical replication and physical replication at the same time.', 'supports', 'The passage states that PostgreSQL supports both mechanisms concurrently.', SUPPORT],
    ]),
    ...P(8, [
      ['Logical replication uses a publish and subscribe model.', 'supports', 'The passage states the same fact.', SUPPORT],
      ['In logical replication, the publisher pulls data from the subscribers.', 'contradicts', 'The passage states that subscribers pull data from the publications.', BUILT],
    ]),
    ...P(9, [
      ['When logical replication of a table typically starts, PostgreSQL takes a snapshot of the table\'s data on the publisher and copies it to the subscriber.', 'supports', 'The passage states the same fact.', SUPPORT],
      ['Logical replication was introduced in PostgreSQL 10.', 'insufficient', 'The passage states no version.', BUILT],
    ]),
    ...P(11, [
      ['A typical use case of logical replication is to replicate between different major versions of PostgreSQL.', 'supports', 'The passage lists this use case.', SUPPORT],
      ['A typical use case of logical replication is to back up the whole cluster.', 'insufficient', 'The passage lists other use cases, and not a backup.', BUILT],
    ]),
    ...P(12, [
      ['When the subscriber is treated as read-only by an application, there will be no conflicts from a single subscription.', 'supports', 'The passage states the same sentence.', SUPPORT],
      ['The subscriber database cannot be used as a publisher for other databases.', 'contradicts', 'The passage states that the subscriber can be used as a publisher for other databases.', BUILT],
    ]),
    ...on(iana.content, 'live', iana.file, iana.from, [
      ['The domains example.com and example.org are maintained for documentation purposes.', 'supports', 'The passage states the same fact.', SUPPORT],
      ['The domains example.com and example.org are available for registration.', 'contradicts', 'The passage states that the domains are not available for registration or transfer.', BUILT],
      ['The domains example.com and example.org are available for transfer.', 'contradicts', 'The passage states that the domains are not available for registration or transfer.', BUILT],
      ['The web services on the example domain hosts are designed to support production applications.', 'contradicts', 'The passage states that the web services are not designed to support production applications.', BUILT],
      ['The page was last revised on 2026-09-27.', 'supports', 'The passage states "Last revised 2026-09-27".', SUPPORT],
      [changed('The page was last revised on 2026-09-27.', '2026-09-27', '2026-09-07'), 'contradicts', 'The passage states 2026-09-27, and the claim states 2026-09-07.', BUILT],
    ]),
  ];
}

/* 5. The excerpts of the recorded live searches of T021, as passages. `[result, rows]`. */

function excerptPairs(): Pair[] {
  const results = searchResults();
  const excerpt = (index: number, rows: readonly Row[]) => on(results[index]!.snippet, 'live', results[index]!.file, results[index]!.from, rows);
  return [
    ...excerpt(42, [
      ['Bun v1.4.5 is a security release.', 'supports', 'The passage states "This is a security release."', SUPPORT],
      ['Bun v1.4.5 was published on 18 November 2026.', 'contradicts', 'The passage states November 19, 2026.', BUILT],
      ['Bun v1.4.5 updates SQLite to version 3.54.1.', 'supports', 'The table of the passage states SQLite 3.54.1 for Bun v1.4.5.', SUPPORT],
      ['Bun v1.4.5 has no bugfix.', 'contradicts', 'The passage has a section "Bugfixes" with four fixes.', SUPPORT],
    ]),
    ...excerpt(43, [
      ['Bun v1.4.4 was published on 22 October 2026.', 'supports', 'The passage states "Published: Thu, 22 Oct 2026" for Bun v1.4.4.', SUPPORT],
      ['Bun v1.4.5 was published on 22 October 2026.', 'contradicts', 'The passage states 19 November 2026 for Bun v1.4.5, and 22 October 2026 for Bun v1.4.4.', BUILT],
      ['Bun v1.4.5 was published at 07:10:25 GMT.', 'supports', 'The passage states "Published: Thu, 19 Nov 2026 07:10:25 GMT".', SUPPORT],
    ]),
    ...excerpt(45, [
      ['Bun v1.4.5 updates SQLite from 3.53.4 to 3.54.1.', 'supports', 'The table of the passage states SQLite 3.53.4 for Bun v1.4.4 and 3.54.1 for Bun v1.4.5.', SUPPORT],
      [changed('Bun v1.4.5 updates SQLite from 3.53.4 to 3.54.1.', '3.54.1', '3.55.1'), 'contradicts', 'The passage states 3.54.1, and the claim states 3.55.1.', BUILT],
      ['Bun v1.4.5 updates BoringSSL from August 2026 to November 2026.', 'supports', 'The table of the passage states these two versions of BoringSSL.', SUPPORT],
    ]),
    ...excerpt(28, [
      ['PostgreSQL has shipped logical replication since version 10 in 2017.', 'supports', 'The passage states the same fact.', SUPPORT],
      ['PostgreSQL has shipped streaming replication since version 10 in 2017.', 'contradicts', 'The passage states that PostgreSQL has shipped streaming replication since version 9.0 in 2010.', BUILT],
      ['Streaming replication makes the standby byte-identical to the primary.', 'supports', 'The passage states that the standby is byte-identical to the primary with streaming replication.', SUPPORT],
    ]),
    ...excerpt(0, [
      ['The database schema and DDL commands are not replicated.', 'supports', 'The passage states the same sentence.', SUPPORT],
      ['The database schema and DDL commands are replicated automatically.', 'contradicts', 'The passage states that the database schema and DDL commands are not replicated.', BUILT],
      ['The initial schema can be copied by hand using pg_dump --schema-only.', 'supports', 'The passage states the same fact.', SUPPORT],
      ['Incremental sequence changes are replicated to the subscriber.', 'contradicts', 'The passage states that incremental sequence changes are not replicated.', BUILT],
      ['Large objects are replicated.', 'contradicts', 'The passage states that large objects are not replicated.', BUILT],
      ['Tables must have a primary key or a unique key.', 'insufficient', 'The passage states no condition on a key of a table.', BUILT],
    ]),
    ...excerpt(11, [
      ['Tables must have a primary key or unique key.', 'supports', 'The passage states the same sentence.', SUPPORT],
      ['Tables do not need a primary key or a unique key.', 'contradicts', 'The passage states that tables must have a primary key or unique key.', BUILT],
      ['Bidirectional replication is supported.', 'contradicts', 'The passage states "No bidirectional replication".', BUILT],
    ]),
    ...excerpt(76, [
      ['The press release is dated 30 October 2025.', 'supports', 'The passage states the date of the press release.', SUPPORT],
      [changed('The press release is dated 30 October 2025.', '2025', '2024'), 'contradicts', 'The passage states 30 October 2025, and the claim states 2024.', BUILT],
      ['The Eurosystem should be ready for a potential first issuance of the digital euro during 2029.', 'supports', 'The passage states the same fact.', SUPPORT],
      [changed('The Eurosystem should be ready for a potential first issuance of the digital euro during 2029.', '2029', '2031'), 'contradicts', 'The passage states 2029, and the claim states 2031.', BUILT],
      ['The preparation phase of the digital euro begun in November 2023 has successfully concluded.', 'supports', 'The passage states the same fact.', SUPPORT],
    ]),
    ...excerpt(73, [
      ['On 29 October 2025, the Governing Council of the ECB decided that the Eurosystem will move to the next phase of the digital euro project.', 'supports', 'The passage states the same fact.', SUPPORT],
      [changed('On 29 October 2025, the Governing Council of the ECB decided that the Eurosystem will move to the next phase of the digital euro project.', 'October', 'September'), 'contradicts', 'The passage states 29 October 2025, and the claim states 29 September 2025.', BUILT],
    ]),
    ...excerpt(80, [
      ['Ninety-four percent of surveyed central banks are exploring a central bank digital currency.', 'supports', 'The passage states the same fact.', SUPPORT],
      [changed('Ninety-four percent of surveyed central banks are exploring a central bank digital currency.', 'Ninety-four', 'Ninety-nine'), 'contradicts', 'The passage states ninety-four percent, and the claim states ninety-nine percent.', BUILT],
      ['A total of 86 central banks participated in the survey.', 'supports', 'The passage states that a total of 86 central banks participated.', SUPPORT],
    ]),
    ...excerpt(81, [
      ['The European Central Bank moved from the initial phase into the preparation phase of the digital euro in November 2023.', 'supports', 'The passage states the same fact.', SUPPORT],
      [changed('The European Central Bank moved from the initial phase into the preparation phase of the digital euro in November 2023.', '2023', '2024'), 'contradicts', 'The passage states November 2023, and the claim states November 2024.', BUILT],
    ]),
    ...excerpt(82, [
      ['The National Bank of Kazakhstan developed a prototype platform for the Digital Tenge in 2021.', 'supports', 'The passage states the same fact.', SUPPORT],
      [changed('The National Bank of Kazakhstan developed a prototype platform for the Digital Tenge in 2021.', '2021', '2011'), 'contradicts', 'The passage states 2021, and the claim states 2011.', BUILT],
      ['The ECB conducted technical prototyping from 2022 to 2023.', 'supports', 'The passage states the same fact.', SUPPORT],
    ]),
    ...excerpt(9, [
      ['Sequences are not replicated through PostgreSQL 18.', 'supports', 'The passage states the same fact.', SUPPORT],
      ['PostgreSQL 19 adds on-demand sync of sequences with REFRESH SEQUENCES.', 'supports', 'The passage states the same fact.', SUPPORT],
      ['PostgreSQL 19 removes the on-demand sync of sequences.', 'contradicts', 'The passage states that PostgreSQL 19 adds the on-demand sync.', BUILT],
      ['A published table with no key rejects updates and deletes.', 'supports', 'The passage states that a published table with neither a key nor a REPLICA IDENTITY setting rejects updates and deletes.', SUPPORT],
    ]),
    ...excerpt(47, [
      ['The latest version of Bun is 1.4.5.', 'supports', 'The passage states "The latest version of Bun is 1.4.5".', SUPPORT],
      [changed('The latest version of Bun is 1.4.5.', '1.4.5', '1.5.0'), 'contradicts', 'The passage states 1.4.5, and the claim states 1.5.0.', BUILT],
      ['patchletter checks the official source daily.', 'supports', 'The passage states the same fact.', SUPPORT],
    ]),
    ...excerpt(72, [
      ['The proportion of the 86 responding central banks that are exploring CBDC has risen to 94 percent.', 'supports', 'The passage states the same fact.', SUPPORT],
      [changed('The proportion of the 86 responding central banks that are exploring CBDC has risen to 94 percent.', '94', '84'), 'contradicts', 'The passage states 94 percent, and the claim states 84 percent.', BUILT],
      ['The next phase of the digital euro, with an actual development and rollout, could start in November 2025 at the earliest.', 'supports', 'The passage states the same fact.', SUPPORT],
    ]),
    ...excerpt(54, [
      ['Different CRDT replicas can proceed independently and be available even under network partitions.', 'supports', 'The passage states that replicas can proceed independently and be available even under network partitions.', SUPPORT],
      ['CRDT replicas must receive updates in the same order to have equivalent state.', 'contradicts', 'The passage states that replicas have equivalent state even if they received the updates in different orders.', BUILT],
    ]),
    ...excerpt(26, [
      ['Logical replication is a method of replicating data objects and their changes, based upon their replication identity (usually a primary key).', 'supports', 'The passage states the same sentence.', SUPPORT],
      ['Physical replication uses exact block addresses and byte-by-byte replication.', 'supports', 'The passage states the same fact.', SUPPORT],
    ]),
    ...excerpt(85, [
      ['More and more central banks are considering hybrid or intermediated architectures.', 'supports', 'The passage states the same fact.', SUPPORT],
      ['Most jurisdictions are considering direct designs, in which the central bank takes on the customer-facing side of payments.', 'contradicts', 'The passage states that only a few jurisdictions are considering direct designs.', SUPPORT],
    ]),
    ...excerpt(100, [
      ['max_worker_processes must be at least one more than max_logical_replication_workers.', 'supports', 'The passage states to set max_worker_processes to a value that is at least one more than max_logical_replication_workers.', SUPPORT],
    ]),
    ...excerpt(40, [
      ['Logical replication sends disk block changes.', 'contradicts', 'The passage states that physical replication sends disk block changes, and that logical replication sends row-by-row changes.', BUILT],
      ['Logical replication sends row-by-row changes.', 'supports', 'The passage states the same fact.', SUPPORT],
    ]),
    ...excerpt(41, [['Bun v1.4.5 was released on 19 November.', 'supports', 'The passage states that robobun released it on 19 Nov.', SUPPORT]]),
    ...excerpt(101, [
      ['Bei der logischen Replikation werden Schemaänderungen (DDL-Befehle wie ALTER TABLE) nicht automatisch repliziert.', 'supports', 'The passage states the same sentence, in German.', SUPPORT],
    ]),
    ...excerpt(6, [['Sequences are not replicated in PostgreSQL logical replication.', 'supports', 'The passage states "Sequences are not replicated".', SUPPORT]]),
    ...excerpt(23, [
      ['In Aurora PostgreSQL, Data Definition Language (DDL) commands such as CREATE, ALTER, and DROP are replicated.', 'contradicts', 'The passage states that DDL commands are not replicated.', BUILT],
    ]),
    ...excerpt(25, [
      ['A publication can contain views and materialized views.', 'contradicts', 'The passage states that a publication contains only tables, and that views and materialized views cannot be replicated.', BUILT],
    ]),
    ...excerpt(16, [
      ['With logical replication, schema changes (DDL) are not replicated.', 'supports', 'The table of the passage states "Not replicated" for schema changes with logical replication.', SUPPORT],
      ['With physical replication, schema changes (DDL) are not replicated.', 'contradicts', 'The table of the passage states "Replicated" for schema changes with physical replication.', BUILT],
    ]),
    // A claim that the excerpt does not support, because the excerpt lacks a part of it or has another subject.
    ...excerpt(45, [['Bun v1.4.5 was published on 19 November 2026.', 'insufficient', 'The passage states no date of publication.', BUILT]]),
    ...excerpt(28, [['The latest version of Bun is 1.4.5.', 'insufficient', 'The passage is about replication in PostgreSQL.', BUILT]]),
    ...excerpt(76, [['Ninety-four percent of surveyed central banks are exploring a central bank digital currency.', 'insufficient', 'The passage is a press release of the ECB, and it states no survey.', BUILT]]),
    ...excerpt(0, [['PostgreSQL has shipped logical replication since version 10 in 2017.', 'insufficient', 'The passage states restrictions, and no version.', BUILT]]),
    ...excerpt(81, [['A total of 86 central banks participated in the survey.', 'insufficient', 'The passage states no survey.', BUILT]]),
    ...excerpt(47, [['The press release is dated 30 October 2025.', 'insufficient', 'The passage is about versions of a software package.', BUILT]]),
  ];
}

/** Splits the pairs into batches of at most `BATCH_PAIRS` pairs whose passages have at most `BATCH_CHARS` characters. */
export function batchesOf(pairs: readonly Pair[]): readonly (readonly Pair[])[] {
  const batches: Pair[][] = [];
  let current: Pair[] = [];
  let chars = 0;
  for (const pair of pairs) {
    if (current.length > 0 && (current.length === BATCH_PAIRS || chars + pair.passage.length > BATCH_CHARS)) {
      batches.push(current);
      current = [];
      chars = 0;
    }
    current.push(pair);
    chars += pair.passage.length;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

const entailmentOf = (pair: Pair): 'entailed' | 'not_entailed' => (pair.relation === 'supports' ? 'entailed' : 'not_entailed');

export function addClaimLabels(builder: SetBuilder): void {
  const smoke = smokePairs();
  const pairs: Pair[] = [...fixturePairs(), ...workloadPairs(), ...smoke.pairs, ...extractionPairs(), ...pagePairs(), ...excerptPairs(), ...smoke.citationsOnly];
  const provenanceOf = (pair: Pair) => ({ kind: pair.kind, from: pair.from, labeling: pair.labeling }) as const;
  batchesOf(pairs).forEach((batch, index) => {
    const files = [...new Set(batch.map(({ file }) => file))];
    const items = batch.map(({ claim, passage }) => ({ claim, passage }));

    const citations = builder.group(`citations-${index}`, 'checkCitations', { citations: items.map(({ claim, passage }) => ({ statement: claim, passage })) }, files);
    batch.forEach((pair, slot) => builder.item('citation_entailment', citations, slot, entailmentOf(pair), pair.why, provenanceOf(pair)));

    const claims = builder.group(`claims-${index}`, 'judgeClaims', { pairs: items }, files);
    batch.forEach((pair, slot) => {
      if (pair.relationUnlabeled === true) {
        builder.exclude('claim_relation', claims, slot, 'The pair has a label for the entailment only. In a table of numbers, a reader can dispute whether the relation is a contradiction or a lack.');
        return;
      }
      builder.item('claim_relation', claims, slot, pair.relation, pair.why, provenanceOf(pair));
    });

    // A call of one pair measures the latency of one item, and its agreement with the call of the batch.
    const [first] = batch;
    const single = builder.latency(`claim-single-${index}`, 'judgeClaims', { pairs: [items[0]!] }, claims, files);
    if (first!.relationUnlabeled !== true) builder.item('claim_relation', single, 0, first!.relation, first!.why, provenanceOf(first!));
    const citation = builder.latency(`citation-single-${index}`, 'checkCitations', { citations: [{ statement: items[0]!.claim, passage: items[0]!.passage }] }, citations, files);
    builder.item('citation_entailment', citation, 0, entailmentOf(first!), first!.why, provenanceOf(first!));
  });
}
