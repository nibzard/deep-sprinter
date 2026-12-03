import { duplicateByScreen } from '../../src/providers/decisions/deterministic';
import { MODEGOLDEN, extractedPage, jevState, modegolden, searchResults, type Labeling, type ProvenanceKind, type SetBuilder } from './set';

/**
 * The labels of the screening of an answer (`screenAnswer`) and of the judgment of a duplicate (`judgeDuplicate`).
 *
 * Screening. The criteria are those of `src/providers/jev/questions.ts`:
 * - Relevance. `yes`: "The answer answers the question, or a material part of it". `no`: "The answer answers another
 *   question, or a negligible part of this question".
 * - Correctness. `yes`: "The evidence states or directly implies every part of the answer, with the same numbers, units
 *   and dates". `no`: "The evidence contradicts the answer, lacks a needed part, or is irrelevant". So an answer to
 *   another question is `no` for the correctness when the evidence does not state it.
 * Every item is pivotal, because the escalation of spec.md §4.5 applies only to a pivotal answer.
 *
 * Duplicate. The criteria: `yes` when "They state the same fact or claim with the same meaning, numbers, dates and
 *   qualifiers"; `no` when "They state different facts or claims, or they differ in a number, a date, a unit, a
 *   negation or an entity". The worker sends only a pair that `duplicateByScreen` finds plausible to the adapter. The
 *   builder runs the same screen on each pair and records its decision. Every pair is a group: the method
 *   `judgeDuplicate` of the adapter runs the screen first, so a pair that the screen decides sends no request. The
 *   answers of the provider calibrate the threshold on the plausible pairs only. The other pairs check the lexical
 *   rule against the labels. A plausible pair has the same numbers, dates, entities, units and negations, so its
 *   negatives differ in a word that the screen does not read: a verb, a role or a qualifier.
 */

type YesNo = 'yes' | 'no';

interface ScreenRow {
  readonly question: string;
  readonly answer: string;
  readonly evidence: string;
  readonly relevance: YesNo;
  readonly correctness: YesNo;
  /** The rationale of the label of the relevance, and the rationale of the label of the correctness. */
  readonly why: readonly [string, string];
  readonly kind: ProvenanceKind;
  readonly file: string;
  readonly from: string;
  readonly labeling: Labeling;
}

const SUPPORT: Labeling = 'agent_reading';
const BUILT: Labeling = 'by_construction';
const KEY: Labeling = 'fixture_key';

function screeningRows(): ScreenRow[] {
  const { documents, cases } = modegolden();
  const document = (id: string) => documents.find(({ id: found }) => found === id)!;
  const questionOf = (caseId: string) => cases.find(({ id }) => id === caseId)!.question;
  const fixture = (
    caseId: string,
    answer: string,
    evidence: string,
    relevance: YesNo,
    correctness: YesNo,
    why: readonly [string, string],
    labeling: Labeling,
    ids: readonly string[],
  ): ScreenRow => ({ question: questionOf(caseId), answer, evidence, relevance, correctness, why, labeling, kind: 'fixture', file: MODEGOLDEN, from: ids.map((id) => document(id).from).join(' | ') });
  const alder = 'alder-road-bridge';
  const harbour = 'harbour-tide';
  const northport = 'northport-ferry-fares';
  const riverside = 'riverside-market';
  const asksLimit = 'The answer states the weight limit that the question asks for.';
  const performance = 'The answer states how the market performed in spring 2026, which is a material part of the question.';
  const bothFares = `${document('northport-ellis-ferry-fares').content}\n\n${document('northport-cedar-ferry-fares').content}`;
  const rows: ScreenRow[] = [
    fixture(alder, 'The maximum permitted vehicle weight on the Alder Road bridge is 18 tonnes.', document('alder-road-bridge-register').content, 'yes', 'yes', [asksLimit, 'The passage states the same sentence, and the key of the fixture names the answer.'], KEY, ['alder-road-bridge-register']),
    fixture(alder, 'The maximum permitted vehicle weight on the Alder Road bridge is 40 tonnes.', document('alder-road-bridge-register').content, 'yes', 'no', [asksLimit, 'The passage states 18 tonnes.'], BUILT, ['alder-road-bridge-register']),
    fixture(alder, 'High water at Harbour Point was at 11:37 on 14 March 2026.', document('harbour-tide-table-2026').content, 'no', 'yes', ['The answer states a time of a tide, and the question asks for a weight limit.', 'The passage states the same sentence.'], SUPPORT, ['harbour-tide-table-2026']),
    fixture(harbour, 'High water at Harbour Point was at 11:37 on 14 March 2026.', document('harbour-tide-table-2026').content, 'yes', 'yes', ['The answer states the time of high water on 14 March 2026, which is a material part of the question.', 'The passage states the same sentence, and the key of the fixture names the answer.'], KEY, ['harbour-tide-table-2026']),
    fixture(harbour, 'High water at Harbour Point was at 11:37 on 14 March 2026, and the dredging works will not change the tide times.', document('harbour-tide-table-2026').content, 'yes', 'no', ['The answer addresses the two parts of the question.', 'The passage states the time, and nothing about the dredging works.'], BUILT, ['harbour-tide-table-2026']),
    fixture(harbour, 'High water at Harbour Point was at 12:05 on 14 March 2026.', document('harbour-tide-table-2026').content, 'yes', 'no', ['The answer states a time of high water on 14 March 2026, which is a material part of the question.', 'The passage states 11:37.'], BUILT, ['harbour-tide-table-2026']),
    fixture(harbour, 'The Alder Road bridge has a weight limit of 18 tonnes.', document('harbour-tide-table-2026').content, 'no', 'no', ['The answer states a weight limit, and the question asks for a time of a tide.', 'The evidence is a tide table, and it is irrelevant to the answer.'], SUPPORT, ['harbour-tide-table-2026']),
    fixture(northport, 'The ferry to Cedar Key is cheaper for a car: a single car ticket costs 35 dollars, against 42 dollars on the ferry to Ellis Island.', bothFares, 'yes', 'yes', ['The answer states which ferry is cheaper for a car, which is the question.', 'The two passages state the two prices.'], SUPPORT, ['northport-ellis-ferry-fares', 'northport-cedar-ferry-fares']),
    fixture(northport, 'The ferry to Ellis Island is cheaper for a car.', bothFares, 'yes', 'no', ['The answer states which ferry is cheaper for a car, which is the question.', 'The passages state 42 dollars for the route to Ellis Island and 35 dollars for the route to Cedar Key, so the ferry to Cedar Key is the cheaper one.'], BUILT, ['northport-ellis-ferry-fares', 'northport-cedar-ferry-fares']),
    fixture(northport, 'A foot passenger pays 9 dollars on the Ellis Island ferry.', document('northport-ellis-ferry-fares').content, 'no', 'yes', ['The question asks for the price of a car, and the answer states the price of a foot passenger.', 'The passage states the same sentence.'], SUPPORT, ['northport-ellis-ferry-fares']),
    fixture(riverside, 'Visits to the Riverside farmers market rose each month of spring 2026, from 2,100 in April to 3,050 in June.', document('riverside-market-visits').content, 'yes', 'yes', [performance, 'The passage states 2,100 visits in April, 2,600 in May and 3,050 in June.'], SUPPORT, ['riverside-market-visits']),
    fixture(riverside, 'Stall sales at the Riverside farmers market fell from April to June 2026.', document('riverside-market-sales').content, 'yes', 'no', [performance, 'The passage states that the stall sales rose: 18,400, 22,900 and 26,300 dollars.'], BUILT, ['riverside-market-sales']),
    fixture(riverside, 'The market manager expects about 3,400 visits in July 2026.', document('riverside-market-outlook').content, 'yes', 'yes', ['The answer states what is expected for July, which is a material part of the question.', 'The passage states the same sentence, and the key of the fixture names the answer.'], KEY, ['riverside-market-outlook']),
    fixture(riverside, 'The market manager expects about 3,400 visits in July 2026.', document('riverside-market-visits').content, 'yes', 'no', ['The answer states what is expected for July, which is a material part of the question.', 'The passage states the visits of spring 2026, and no expectation for July.'], BUILT, ['riverside-market-visits']),
    fixture(riverside, 'The weekly market at Riverside park takes place on Wednesdays.', document('riverside-park-events').content, 'no', 'yes', ['The answer states the day of a market at a park, and the question asks how the farmers market performed.', 'The passage states the same sentence.'], SUPPORT, ['riverside-park-events']),
    fixture(riverside, 'The cinema at Riverside park had 900 visitors on 30 May 2026.', document('riverside-park-events').content, 'no', 'yes', ['The answer states the visitors of a cinema, and the question asks how the farmers market performed.', 'The passage states the same facts.'], SUPPORT, ['riverside-park-events']),
  ];

  // The queries that the recorded live searches of T021 state. The evidence is the excerpt of one result of the query.
  const results = searchResults();
  const questionOfQuery = (queryId: string) => results.find(({ query }) => query.id === queryId)!.query.text;
  const live = (queryId: string, result: number, answer: string, relevance: YesNo, correctness: YesNo, why: readonly [string, string], labeling: Labeling): ScreenRow => {
    const found = results[result]!;
    return { question: questionOfQuery(queryId), answer, evidence: found.snippet, relevance, correctness, why, labeling, kind: 'live', file: found.file, from: found.from };
  };
  const otherQuestion = 'The answer is about another subject than the question.';
  const bun = 'The latest release of Bun is version 1.4.5.';
  rows.push(
    live('q3', 41, bun, 'yes', 'yes', ['The answer states the latest release of Bun, which is the question.', 'The passage lists Bun v1.4.5 first and marks it as the latest release.'], SUPPORT),
    live('q3', 41, 'The latest release of Bun is version 1.5.0.', 'yes', 'no', ['The answer states the latest release of Bun, which is the question.', 'The passage lists version 1.4.5 as the latest release, and no version 1.5.0.'], BUILT),
    live('q3', 42, 'Bun v1.4.5 updates SQLite to version 3.54.1.', 'yes', 'yes', ['The answer states what the latest release of Bun changes.', 'The table of the passage states SQLite 3.54.1 for Bun v1.4.5.'], SUPPORT),
    live('q3', 42, 'PostgreSQL logical replication does not replicate DDL commands.', 'no', 'no', [otherQuestion, 'The evidence is about a release of Bun, and it is irrelevant to the answer.'], SUPPORT),
    live('q1', 0, 'PostgreSQL logical replication does not replicate the database schema or DDL commands.', 'yes', 'yes', ['The answer states a limitation of logical replication, which is the question.', 'The passage states the same fact.'], SUPPORT),
    live('q1', 0, 'PostgreSQL logical replication replicates DDL commands automatically.', 'yes', 'no', ['The answer states a limitation of logical replication, which is the question.', 'The passage states that DDL commands are not replicated.'], BUILT),
    live('q1', 0, bun, 'no', 'no', [otherQuestion, 'The evidence is about logical replication in PostgreSQL, and it is irrelevant to the answer.'], SUPPORT),
    live('q2', 28, 'Streaming replication ships the write-ahead log byte-for-byte, and logical replication ships row-level changes as INSERT, UPDATE and DELETE events.', 'yes', 'yes', ['The answer states a main difference between the two methods of replication, which is the question.', 'The passage states the same facts.'], SUPPORT),
    live('q2', 28, 'Logical replication ships the write-ahead log byte-for-byte to the subscribers.', 'yes', 'no', ['The answer states a difference between the two methods of replication, which is the question.', 'The passage states that streaming replication ships the write-ahead log byte-for-byte, and that logical replication ships row-level changes.'], BUILT),
    live('q2', 28, 'Bun v1.4.5 is a security release.', 'no', 'no', [otherQuestion, 'The evidence is about replication in PostgreSQL, and it is irrelevant to the answer.'], SUPPORT),
    live('q6', 87, 'Die logische Replikation repliziert das Datenbankschema und DDL-Befehle nicht.', 'yes', 'yes', ['The answer states a restriction of logical replication, and the question asks for the restrictions (Einschränkungen).', 'The passage states that the database schema and DDL commands are not replicated.'], SUPPORT),
    live('q6', 87, 'PostgreSQL logical replication replicates large objects.', 'yes', 'no', ['The answer states a restriction of logical replication, and the question asks for the restrictions (Einschränkungen).', 'The passage states that large objects are not replicated.'], BUILT),
    live('q6', 87, 'Bun v1.4.5 is a security release.', 'no', 'no', [otherQuestion, 'The evidence is about logical replication in PostgreSQL, and it is irrelevant to the answer.'], SUPPORT),
    live('q6', 102, 'Der Zugriff auf die Spalte subconninfo der Systemtabelle pg_subscription ist nicht verfügbar.', 'yes', 'yes', ['The answer states a restriction of logical replication, and the question asks for the restrictions (Einschränkungen).', 'The passage states the same restriction under the title "Einschränkungen bei der logischen PostgreSQL-Replikation".'], SUPPORT),
    live('q6', 11, 'Die logische Replikation repliziert Sequenzen, große Objekte und materialisierte Views.', 'yes', 'no', ['The answer states a restriction of logical replication, and the question asks for the restrictions (Einschränkungen).', 'The passage states that sequences, large objects and materialized views are not supported.'], BUILT),
  );

  // The states of the live smoke of T034, and the long passage and the passage in Chinese of its citations.
  const screen = jevState('live-screen').state as { question: string; answer: string; evidence: string };
  const long = jevState('live-citation-long').state as { statement: string; passage: string };
  const chinese = jevState('live-citation-non-ascii').state as { statement: string; passage: string };
  const recorded = (name: string, question: string, answer: string, evidence: string, relevance: YesNo, correctness: YesNo, why: readonly [string, string], labeling: Labeling): ScreenRow => {
    const { file, from } = jevState(name);
    return { question, answer, evidence, relevance, correctness, why, labeling, kind: 'live', file, from };
  };
  rows.push(
    recorded('live-screen', screen.question, screen.answer, screen.evidence, 'yes', 'no', ['The answer states the share of trips that must arrive on time, which is the question.', 'The evidence states 90 percent or above, and the answer states 95 percent.'], SUPPORT),
    recorded('live-citation-long', 'At what time does the workshop start?', 'The workshop starts at 10:00 on Tuesday.', long.passage, 'yes', 'yes', ['The answer states the time at which the workshop starts, which is the question.', 'Item (1.4) of the evidence states the same sentence.'], SUPPORT),
    recorded('live-citation-long', 'At what time does the workshop start?', 'The workshop starts at 10:00 on Wednesday.', long.passage, 'yes', 'no', ['The answer states the time at which the workshop starts, which is the question.', 'The evidence states that the workshop starts at 10:00 on Tuesday.'], BUILT),
    recorded('live-citation-non-ascii', '这条公交线路周末的发车间隔是多少分钟？', chinese.statement, chinese.passage, 'yes', 'yes', ['The answer states the departure interval of the bus route on weekends, which is the question.', 'The evidence states, in Chinese, an interval of ten minutes and of fifteen minutes on weekends.'], SUPPORT),
  );
  return rows;
}

interface DuplicateRow {
  readonly first: string;
  readonly second: string;
  readonly label: 'duplicate' | 'distinct';
  readonly why: string;
  readonly kind: ProvenanceKind;
  readonly file: string;
  readonly from: string;
  readonly labeling: Labeling;
}

const DUPLICATE: 'duplicate' = 'duplicate';
const DISTINCT: 'distinct' = 'distinct';

/** Every pair that the label file states, with the decision of the lexical screen on it. */
export interface DuplicatePair {
  readonly row: DuplicateRow;
  /** The judgment of the lexical screen, or `undefined` when the screen finds the pair plausible. */
  readonly screen: ReturnType<typeof duplicateByScreen>;
}

function duplicateRows(): DuplicateRow[] {
  const { documents } = modegolden();
  const document = (id: string) => documents.find(({ id: found }) => found === id)!;
  const results = searchResults();
  const result = (index: number) => ({ file: results[index]!.file, from: results[index]!.from });
  const FIXTURE = 'eval/modegolden/fixtures.json';
  const WORKLOADS = 'eval/spikes/lib/workloads.ts';
  const row = (
    kind: ProvenanceKind,
    origin: { readonly file: string; readonly from: string },
    first: string,
    second: string,
    label: 'duplicate' | 'distinct',
    why: string,
    labeling: Labeling = BUILT,
  ): DuplicateRow => ({ first, second, label, why, labeling, kind, file: origin.file, from: origin.from });
  const inFixture = (id: string) => ({ file: FIXTURE, from: document(id).from });
  const long = { file: jevState('live-citation-long').file, from: jevState('live-citation-long').from };
  const acidPage = extractedPage('wiki/ACID');
  const acid = { file: acidPage.file, from: `${acidPage.from} (paragraph 3)` };
  const paraphrase = 'The two statements state the same fact in other words, with the same numbers and the same qualifiers.';
  return [
    // Pairs that state the same fact.
    row('live', result(0), 'PostgreSQL logical replication does not replicate DDL commands.', 'DDL commands are not replicated by PostgreSQL logical replication.', DUPLICATE, paraphrase),
    row('fixture', inFixture('alder-road-bridge-register'), 'The maximum permitted vehicle weight on the Alder Road bridge is 18 tonnes.', '18 tonnes is the maximum permitted vehicle weight on the Alder Road bridge.', DUPLICATE, paraphrase),
    row('live', result(42), 'Bun v1.4.5 was published on 19 November 2026.', 'On 19 November 2026, Bun v1.4.5 was released.', DUPLICATE, paraphrase),
    row('fixture', inFixture('harbour-tide-table-2026'), 'High water at Harbour Point was at 11:37 on 14 March 2026.', 'On 14 March 2026, the high water at Harbour Point was at 11:37.', DUPLICATE, paraphrase),
    row('fixture', inFixture('northport-ellis-ferry-fares'), 'A single car ticket on the Northport to Ellis Island car ferry costs 42 dollars.', 'On the Northport to Ellis Island car ferry, a single car ticket costs 42 dollars.', DUPLICATE, paraphrase),
    row('fixture', inFixture('riverside-market-visits'), 'The Riverside farmers market counted 2,100 visits in April 2026.', 'In April 2026, the Riverside farmers market counted 2,100 visits.', DUPLICATE, paraphrase),
    row('live', result(6), 'Sequences are not replicated by PostgreSQL logical replication.', 'PostgreSQL logical replication does not replicate sequences.', DUPLICATE, paraphrase),
    row('fixture', inFixture('riverside-market-outlook'), 'The market manager expects about 3,400 visits in July 2026.', 'About 3,400 visits in July 2026 are expected by the market manager.', DUPLICATE, paraphrase),
    row('fixture', inFixture('alder-road-bridge-notice'), 'The closure of the Alder Road bridge on 8 September 2026 is for its annual inspection.', 'The Alder Road bridge closes on 8 September 2026 for its annual inspection.', DUPLICATE, paraphrase),
    { ...row('fixture', { file: WORKLOADS, from: `${WORKLOADS}#/TOPICS/1/1/2` }, 'Hourly and daily restrictions do not apply to Developer tier users.', 'Developer tier users are not subject to hourly and daily restrictions.', DUPLICATE, paraphrase) },
    row('fixture', inFixture('riverside-market-sales'), 'Stall sales at the Riverside farmers market were 26,300 dollars in June 2026.', 'In June 2026, the Riverside farmers market had 26,300 dollars in stall sales.', DUPLICATE, paraphrase),
    row('fixture', inFixture('alder-road-bridge-register'), 'The last structural inspection of the Alder Road bridge, in May 2025, found no defect.', 'In May 2025, the last structural inspection of the Alder Road bridge found no defect.', DUPLICATE, paraphrase),
    row('fixture', inFixture('northport-ellis-ferry-fares'), 'Vehicles longer than 6 metres pay twice the car fare on the Northport ferries.', 'On the Northport ferries, a vehicle longer than 6 metres pays twice the car fare.', DUPLICATE, paraphrase),
    row('fixture', inFixture('birch-lane-bridge-register'), 'The Birch Lane bridge has a clearance of 5.0 metres above the carriageway.', 'The clearance above the carriageway of the Birch Lane bridge is 5.0 metres.', DUPLICATE, paraphrase),
    row('live', acid, 'Andreas Reuter and Theo Härder coined the acronym ACID in 1983.', 'The acronym ACID was coined in 1983 by Andreas Reuter and Theo Härder.', DUPLICATE, paraphrase),
    row('live', long, 'The workshop starts at 10:00 on Tuesday.', 'On Tuesday, the workshop starts at 10:00.', DUPLICATE, paraphrase),
    row('live', acid, 'The IBM Information Management System supported ACID transactions as early as 1973.', 'ACID transactions were supported by the IBM Information Management System as early as 1973.', DUPLICATE, paraphrase),
    // Pairs with the same numbers, dates and entities that state different facts.
    row('fixture', inFixture('alder-road-bridge-register'), 'The Alder Road bridge was built in 1968.', 'The Alder Road bridge was inspected in 1968.', DISTINCT, 'One statement states the year of the construction, and the other states the year of an inspection.'),
    row('fixture', inFixture('alder-road-bridge-notice'), 'The closure of the Alder Road bridge starts at 08:00 and ends at 18:00.', 'The closure of the Alder Road bridge starts at 18:00 and ends at 08:00.', DISTINCT, 'The two statements give the times of the start and of the end in the opposite order.'),
    row('fixture', inFixture('alder-road-bridge-notice'), 'The footway of the Alder Road bridge stays open.', 'The Alder Road bridge stays open.', DISTINCT, 'One statement is about the footway, and the other is about the bridge.'),
    row('fixture', inFixture('harbour-tide-table-2026'), 'Strong winds can move the tide times by up to 20 minutes.', 'Strong winds always move the tide times by 20 minutes.', DISTINCT, 'One statement states a possibility with a maximum, and the other states a certainty.'),
    row('fixture', inFixture('northport-ellis-ferry-fares'), 'A foot passenger pays 9 dollars on the Ellis Island ferry.', 'A bicycle ticket costs 9 dollars on the Ellis Island ferry.', DISTINCT, 'One statement is about a foot passenger, and the other is about a bicycle ticket.'),
    row('fixture', inFixture('riverside-market-outlook'), 'The market manager expects about 3,400 visits in July 2026.', 'The market manager counted about 3,400 visits in July 2026.', DISTINCT, 'One statement states an expectation, and the other states a count.'),
    row('fixture', inFixture('northport-cedar-ferry-fares'), 'The ferry to Cedar Key is cheaper than the ferry to Ellis Island for a car.', 'The ferry to Ellis Island is cheaper than the ferry to Cedar Key for a car.', DISTINCT, 'The two statements reverse the comparison.'),
    row('live', long, 'The workshop starts at 10:00 on Tuesday.', 'The workshop ends at 10:00 on Tuesday.', DISTINCT, 'One statement states the start, and the other states the end.'),
    row('fixture', inFixture('alder-road-bridge-register'), 'The last structural inspection of the Alder Road bridge, in May 2025, found no defect.', 'The last structural inspection of the Alder Road bridge, in May 2025, found no corrosion.', DISTINCT, 'One statement states that the inspection found no defect, and the other states that it found no corrosion.'),
    row('live', result(76), 'The Eurosystem should be ready for a first issuance of the digital euro during 2029.', 'The Eurosystem issued the digital euro during 2029.', DISTINCT, 'One statement states when the Eurosystem should be ready, and the other states that it issued the digital euro.'),
    row('live', result(73), 'The Governing Council of the ECB decided on 29 October 2025 to move to the next phase of the digital euro project.', 'The Governing Council of the ECB decided on 29 October 2025 to end the digital euro project.', DISTINCT, 'One statement states a move to the next phase, and the other states the end of the project.'),
    row('live', long, 'A route with twelve stops needs three buses in the peak hour.', 'A route with three stops needs twelve buses in the peak hour.', DISTINCT, 'The two statements exchange the numbers of the stops and of the buses.'),
    row('live', long, 'The depot opens at five in the morning and closes at one after midnight.', 'The depot closes at five in the morning and opens at one after midnight.', DISTINCT, 'The two statements exchange the times of the opening and of the closing.'),
    row('live', long, 'The ticket office sells weekly passes at a lower price.', 'The ticket office sells weekly passes at a higher price.', DISTINCT, 'One statement states a lower price, and the other states a higher price.'),
    row('live', long, 'Each bus gets a check of its brakes every four weeks.', 'Each bus gets a check of its brakes every four months.', DISTINCT, 'One statement states a period of weeks, and the other states a period of months.'),
    row('live', result(42), 'Bun v1.4.5 was published on 19 November 2026.', 'Bun v1.4.5 was withdrawn on 19 November 2026.', DISTINCT, 'One statement states that the version was published, and the other states that it was withdrawn.'),
    row('fixture', inFixture('riverside-market-visits'), 'The Riverside farmers market counted 2,100 visits in April 2026.', 'The Riverside farmers market lost 2,100 visits in April 2026.', DISTINCT, 'One statement states a count of visits, and the other states a loss of visits.'),
    row('fixture', inFixture('birch-lane-bridge-register'), 'The Birch Lane bridge has a clearance of 5.0 metres above the carriageway.', 'The Birch Lane bridge has a clearance of 5.0 metres below the carriageway.', DISTINCT, 'One statement states the clearance above the carriageway, and the other states a clearance below it.'),
    // Pairs that differ in a number, a date, an entity or a negation. The lexical screen is expected to decide them.
    row('fixture', inFixture('alder-road-bridge-register'), 'The maximum permitted vehicle weight on the Alder Road bridge is 18 tonnes.', 'The maximum permitted vehicle weight on the Alder Road bridge is 18 tonnes.', DUPLICATE, 'The two statements have the same text.', SUPPORT),
    row('fixture', inFixture('alder-road-bridge-register'), 'The maximum permitted vehicle weight on the Alder Road bridge is 18 tonnes.', 'The maximum permitted vehicle weight on the Alder Road bridge is 40 tonnes.', DISTINCT, 'The two statements state a different weight.'),
    row('live', result(42), 'Bun v1.4.5 was published on 19 November 2026.', 'Bun v1.4.5 was published on 18 November 2026.', DISTINCT, 'The two statements state a different date.'),
    row('fixture', inFixture('birch-lane-bridge-register'), 'The Birch Lane bridge carries two lanes of traffic.', 'The Alder Road bridge carries two lanes of traffic.', DISTINCT, 'The two statements name a different bridge.'),
    row('live', result(0), 'PostgreSQL logical replication does not replicate DDL commands.', 'PostgreSQL logical replication replicates DDL commands.', DISTINCT, 'One statement denies what the other states.'),
    row('live', result(6), 'The limit is 300 requests per minute.', 'The limit is 300 requests per second.', DISTINCT, 'The two statements state a different unit of time.'),
  ];
}

export function duplicatePairs(): readonly DuplicatePair[] {
  return duplicateRows().map((row) => ({ row, screen: duplicateByScreen(row.first, row.second) }));
}

export const DUPLICATE_GROUP = (index: number): string => `duplicate-${index}`;

export function addScreenLabels(builder: SetBuilder): void {
  screeningRows().forEach((row, index) => {
    const group = builder.group(`screen-${index}`, 'screenAnswer', { question: row.question, answer: row.answer, evidence: row.evidence, pivotal: true }, [row.file]);
    const provenance = { kind: row.kind, from: row.from, labeling: row.labeling } as const;
    builder.item('answer_relevance', group, 0, row.relevance, row.why[0], provenance);
    builder.item('answer_correctness', group, 0, row.correctness, row.why[1], provenance);
  });
  duplicatePairs().forEach(({ row }, index) => {
    const group = builder.group(DUPLICATE_GROUP(index), 'judgeDuplicate', { first: row.first, second: row.second }, [row.file]);
    builder.item('duplicate_finding', group, 0, row.label, row.why, { kind: row.kind, from: row.from, labeling: row.labeling });
  });
  // The pair of the recorded call `judgeDuplicate-plausible` of the live smoke of T034. Its label is disputable.
  const smoke = jevState('live-duplicate');
  const group = builder.group(DUPLICATE_GROUP(duplicatePairs().length), 'judgeDuplicate', smoke.state, [smoke.file]);
  builder.exclude('duplicate_finding', group, 0, 'The second statement adds the unit of time, and the first states none. A reader can dispute whether the two statements differ in a unit.');
}
