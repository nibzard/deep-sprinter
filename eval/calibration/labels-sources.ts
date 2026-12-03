import { MODEGOLDEN, jevState, modegolden, searchResults, type SetBuilder, type SearchResult } from './set';

/**
 * The labels of the judgments of a source: its relevance for a question and its likelihood of being a primary source.
 * The criteria are those of `src/providers/jev/questions.ts` (`sourceQuestions`). The labeler read each criteria and
 * each text on 2026-12-03.
 *
 * Readings of the criteria:
 * - Relevance. `yes` when the title or the excerpt states information that answers a part of the question. `no` when
 *   the source is about another subject, or when the excerpt has no part of the answer.
 * - Primary source. `yes` when the source is the origin of what its excerpt states: an official document of the party
 *   that made the decision or the measurement, original research, or the page of a project about its own project. `no`
 *   when the excerpt repeats what another source states, or does not show its origin. A document of a party about the
 *   product of another party is not primary: the guidance of AWS about PostgreSQL repeats the PostgreSQL documentation.
 * - `?` The label is excluded, because a careful reader can dispute it. The reason is in place of the rationale.
 */

/** `y`: the label is yes. `n`: the label is no. `?`: the label is excluded. */
type Mark = 'y' | 'n' | '?';

interface Reading {
  readonly relevance: Mark;
  readonly primary: Mark;
  /** The rationale of the label of the relevance, and the rationale of the label of the primary source. */
  readonly why: readonly [string, string];
}

const NONSENSE = 'The query has five words without a meaning. The result is about another subject.';

const READINGS: readonly Reading[] = [
  // q1: "PostgreSQL logical replication limitations"
  { relevance: 'y', primary: 'y', why: ['The excerpt lists the restrictions of logical replication, in the official documentation of PostgreSQL.', 'The PostgreSQL project publishes the restrictions of its own feature.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt states limitations of logical replication: DDL, sequence and large object operations are not replicated.', 'The guidance of AWS repeats restrictions that the PostgreSQL documentation states.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt states that DDL statements are not published in the stream of logical replication, which is a limitation.', 'A blog of a vendor explains the behavior of PostgreSQL, and the PostgreSQL project is the origin.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt states what logical replication does not replicate: the schema, the sequences and the large objects.', 'A blog repeats the restrictions of the PostgreSQL documentation.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt states that schema DDL, sequence state and large objects are not copied by logical replication.', 'A blog repeats the restrictions of the PostgreSQL documentation.'] },
  { relevance: 'y', primary: 'y', why: ['The excerpt states notes and limitations of logical replication on the Cloud SQL service.', 'The official documentation of Cloud SQL is the origin of the limitations of its own service.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt states that sequences and other database objects are not replicated.', 'A blog repeats restrictions of PostgreSQL.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt lists the key limitations: schema changes, sequences and large objects are not replicated.', 'A blog of a vendor repeats restrictions of PostgreSQL.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt states that DDL is not replicated, in the words of the PostgreSQL documentation.', 'A personal blog quotes the PostgreSQL documentation.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt has a section on the limitations of logical replication and lists what it does not carry.', 'A glossary of a vendor repeats restrictions of PostgreSQL.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt states what logical replication does not do, and that conflicts stop the apply.', 'A blog repeats the behavior of PostgreSQL.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt lists restrictions: a table must have a primary key or a unique key, there is no bidirectional replication, and DDL runs by hand.', 'An academy page of a company repeats restrictions of PostgreSQL.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt states that logical replication does not support DDL operations.', 'The guidance of AWS repeats restrictions of PostgreSQL.'] },
  { relevance: '?', primary: 'y', why: ['The excerpt lists use cases of logical replication. The page states the restrictions in a part that the excerpt does not contain.', 'The PostgreSQL project publishes its own documentation.'] },
  { relevance: 'y', primary: 'y', why: ['The excerpt states limitations of logical replication with Multi-AZ DB clusters.', 'The official documentation of Amazon RDS is the origin of the limitations of its own service.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt states operational gaps of logical replication: generated columns are not in the stream, conflicts stop the apply worker, and replication slots retain WAL files.', 'The gaps that the excerpt states are gaps of PostgreSQL, and the PostgreSQL project is their origin. The excerpt states no change of Amazon RDS.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt has a table that states that schema changes (DDL) are not replicated.', 'A blog repeats restrictions of PostgreSQL.'] },
  { relevance: 'n', primary: 'y', why: ['The excerpt compares solutions for replication and states no restriction of logical replication.', 'The PostgreSQL project publishes its own documentation.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt states that logical replication does not replicate sequences, large objects or some system tables.', 'A blog repeats restrictions of PostgreSQL.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt states what logical replication does not reproduce: DDL, sequences, large objects and roles.', 'A blog repeats restrictions of PostgreSQL.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt states a current limitation of PostgreSQL logical replication: schema changes are not replicated.', 'A blog of AWS repeats the restrictions of the PostgreSQL documentation.'] },
  { relevance: '?', primary: 'y', why: ['The excerpt explains the replication of generated columns. A reader can dispute whether it states a restriction.', 'The PostgreSQL project publishes its own documentation.'] },
  { relevance: '?', primary: 'y', why: ['The excerpt explains the architecture of logical replication, and no restriction.', 'The PostgreSQL project publishes its own documentation.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt states a restriction of logical replication on Aurora: DDL commands are not replicated.', 'A blog of AWS repeats restrictions of PostgreSQL.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt states the biggest limitation: logical replication does not replicate schema changes.', 'A blog repeats restrictions of PostgreSQL.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt states limitations: a publication contains only tables, and views, materialized views and foreign tables are not replicated.', 'A blog of a company repeats restrictions of PostgreSQL.'] },
  // q2: "What are the main differences between logical replication and physical streaming replication in PostgreSQL?"
  { relevance: 'y', primary: 'y', why: ['The excerpt contrasts logical replication with physical replication, which uses exact block addresses.', 'The PostgreSQL project publishes its own documentation.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt states that physical replication follows the storage state of the cluster and that logical replication follows selected data changes.', 'A blog explains the two models of PostgreSQL, and the PostgreSQL project is the origin.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt states that streaming replication ships the WAL byte for byte and that logical replication ships row-level changes.', 'A guide explains the behavior of PostgreSQL, and the PostgreSQL project is the origin.'] },
  { relevance: 'y', primary: 'y', why: ['The excerpt states that logical replication sends a stream of data modifications on a per-table basis.', 'The PostgreSQL project publishes its own documentation.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt states that physical replication copies the whole cluster and that logical replication copies some tables.', 'A blog explains the behavior of PostgreSQL.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt states that streaming replication is for high availability and read scaling, and that logical replication is for selective replication.', 'A blog explains the behavior of PostgreSQL.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt states that streaming replication copies exact block addresses and that logical replication copies a table subset.', 'A comparison page explains the behavior of PostgreSQL.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt states that logical replication decodes the WAL into row changes and sends them to a subscriber.', 'A blog explains the behavior of PostgreSQL.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt states that physical replication sends native WAL and that logical replication sends selected table changes.', 'A blog explains the behavior of PostgreSQL.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt states that PostgreSQL has two methods of replication and that both use the write-ahead log.', 'A blog of a vendor explains the behavior of PostgreSQL.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt states that logical replication decodes the WAL into logical changes and that streaming replication ships raw WAL bytes.', 'The documentation of Snowflake explains the behavior of PostgreSQL, and the PostgreSQL project is the origin.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt explains replication of a primary and a replica, with PostgreSQL as an example.', 'A tutorial explains the behavior of PostgreSQL.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt states that physical replication makes a byte-for-byte copy of the whole cluster.', 'A blog explains the behavior of PostgreSQL.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt states that logical replication was introduced in PostgreSQL 10 and copies data objects by their replication identity.', 'A blog of a company explains the behavior of PostgreSQL.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt states that logical replication sends row-by-row changes and that physical replication sends disk block changes.', 'An answer on a site of questions and answers explains the behavior of PostgreSQL.'] },
  // q3: "Bun JavaScript runtime latest release"
  { relevance: 'y', primary: 'y', why: ['The excerpt lists the releases of Bun, and version 1.4.5 is the first.', 'The page of releases of the project is the origin of its releases.'] },
  { relevance: 'y', primary: 'y', why: ['The excerpt states that Bun v1.4.5 is a security release, with its date.', 'The blog of the project is the origin of its release notes.'] },
  { relevance: 'y', primary: 'y', why: ['The excerpt states that version 1.4.5 was published on 19 November 2026.', 'The feed of the blog of the project is the origin of its release notes.'] },
  { relevance: 'y', primary: 'y', why: ['The excerpt states that Bun v1.4.5 is the latest release.', 'The site of the project is the origin of the version that it ships.'] },
  { relevance: 'y', primary: 'y', why: ['The excerpt is the release note of version 1.4.5 with its updated dependencies.', 'The blog of the project is the origin of its release notes.'] },
  { relevance: 'y', primary: 'y', why: ['The excerpt states that the latest release is version 1.4.5 of 19 November 2026.', 'The blog of the project is the origin of its release notes.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt states that the latest version of Bun is 1.4.5.', 'The page states that it reads the versions from the Git tags of the project, and the project is the origin.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt states that the latest release is bun-v1.4.5 of 19 November 2026.', 'A site that tracks releases repeats the releases of the project.'] },
  { relevance: 'y', primary: 'y', why: ['The excerpt states that the latest release is version 1.4.5 of 19 November 2026.', 'The blog of the project is the origin of its release notes.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt states that the latest Bun release is bun-v1.4.5, published on 19 November 2026.', 'A site that tracks releases repeats what the project publishes on GitHub.'] },
  { relevance: 'y', primary: 'y', why: ['The excerpt states that Bun v1.4.5 is a security release of November 2026.', 'The site of the project is the origin of the version that it ships.'] },
  { relevance: 'y', primary: 'y', why: ['The excerpt states that Bun v1.4.5 is a security release of November 2026.', 'The site of the project is the origin of the version that it ships.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt states that Bun released version 1.4.5 as a security update.', 'A site that collects releases repeats the releases of the project, and it links to the source.'] },
  // q4: "sequence-based CRDT register algorithm". The query names a sequence CRDT and a register CRDT, and it does not
  // say which one it means. A result is relevant when its title or its excerpt states information about one of the two.
  { relevance: '?', primary: 'y', why: ['The excerpt is the abstract of a survey of CRDTs. It names no sequence and no register, so a reader can dispute that it answers a part of the question.', 'A survey that ACM Computing Surveys published is original research.'] },
  { relevance: 'y', primary: 'n', why: ['The title names sequence CRDTs, and the excerpt states that the position identifiers of a sequence CRDT are unique and densely ordered.', 'A blog explains schemes that publications state.'] },
  { relevance: '?', primary: 'y', why: ['The excerpt explains operation-based CRDTs in general. It names no sequence and no register, so a reader can dispute that it answers a part of the question.', 'A survey that ACM Computing Surveys published is original research.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt defines a sequence for text editing as a totally ordered set of elements with unique identifiers.', 'Personal notes explain constructions that publications state.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt states the algorithm of the last-write-wins register, which timestamps each update.', 'A blog explains known algorithms.'] },
  { relevance: 'y', primary: 'y', why: ['The excerpt states the sequence path of the ESBT sequence CRDT.', 'The paper on arXiv is original research.'] },
  { relevance: 'y', primary: 'y', why: ['The excerpt states how a log-structured CRDT records the assign operation of a register in an operation log.', 'The paper is original research of its authors.'] },
  { relevance: 'y', primary: 'y', why: ['The excerpt states how a log-based CRDT records the assign operation of a register in an operation log.', 'The paper on the page of an author is original research.'] },
  { relevance: '?', primary: '?', why: ['The excerpt is a slide of a talk about state-based CRDTs and a counter. It names no sequence and no register.', 'A reader can dispute whether a talk of a researcher is original research or a report of known results.'] },
  { relevance: 'y', primary: 'y', why: ['The excerpt states the version stamps of the log-based CRDT, and the register as an example.', 'The paper in a public repository of the NSF is original research.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt states the laws of the merge of a state-based CRDT, with registers as examples of data types.', 'A field guide explains laws that publications state.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt states that a register of an operation-based CRDT wraps an ordinary data type.', 'A blog explains known algorithms.'] },
  { relevance: 'y', primary: '?', why: ['The excerpt states an optimization of a list CRDT for a replica that inserts a sequence of characters.', 'A survey on a blog reports techniques that publications state. A reader can dispute the origin.'] },
  { relevance: '?', primary: '?', why: ['The excerpt defines CRDTs in general and states no algorithm of a sequence or of a register.', 'An entry of an encyclopedia is a reference work. A reader can dispute whether it is the origin.'] },
  { relevance: 'y', primary: 'y', why: ['The excerpt states that a log-based CRDT tags each operation with a version stamp, and the register as an example.', 'The paper in the repository of the laboratory of the authors is original research.'] },
  { relevance: '?', primary: '?', why: ['The excerpt states the algorithm of a counter, and no sequence and no register.', 'A survey on a blog reports techniques that publications state. A reader can dispute the origin.'] },
  // q5: central bank digital currencies (the recorded query ends in the middle of a clause)
  { relevance: 'y', primary: 'y', why: ['The excerpt states the issues of the design of a retail CBDC system.', 'The report of the BIS is the origin of its analysis.'] },
  { relevance: 'y', primary: 'y', why: ['The excerpt states how the technical architecture of the digital euro would work.', 'The ECB is the origin of the information about its own project.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt states the share of central banks that explore a CBDC.', 'The policy paper of the IMF repeats the result of a survey of the BIS, and the BIS is the origin.'] },
  { relevance: 'y', primary: 'y', why: ['The excerpt states the decision of the Governing Council of the ECB of 29 October 2025 on the digital euro.', 'The ECB is the origin of the information about its own project.'] },
  { relevance: 'y', primary: 'y', why: ['The excerpt states the features of the design that central banks contemplate for retail CBDCs.', 'The report of the BIS is the origin of the results of its survey.'] },
  { relevance: 'y', primary: 'y', why: ['The excerpt describes the pilot of the digital euro and its purpose.', 'The ECB is the origin of the information about its own project.'] },
  { relevance: 'y', primary: 'y', why: ['The excerpt states that the Eurosystem should be ready for a first issuance of the digital euro during 2029.', 'The press release of the ECB is the origin of the information about its own project.'] },
  { relevance: 'y', primary: 'y', why: ['The excerpt states the next phase of the digital euro project and a possible pilot in 2027.', 'The annual report of the ECB is the origin of the information about its own project.'] },
  { relevance: 'y', primary: 'y', why: ['The excerpt states the four key issues of the design of a retail CBDC system.', 'The report of the BIS is the origin of its analysis.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt states that the ECB continued its work on the digital euro and that CBDC pilots expand.', 'The policy paper of the IMF reports the work of the ECB with a reference to the ECB, and the ECB is the origin.'] },
  { relevance: 'y', primary: 'y', why: ['The excerpt states that ninety-four percent of the central banks that answered the survey explore a CBDC.', 'The report of the BIS is the origin of the results of its survey.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt states that the ECB moved from the initial phase to the preparation phase of the digital euro in November 2023.', 'The policy paper of the IMF reports the phases of the project of the ECB, and the ECB is the origin.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt states that the National Bank of Kazakhstan built a prototype platform for the Digital Tenge in 2021.', 'The note of the IMF reports the pilots of central banks with references to them, and the central banks are the origin.'] },
  { relevance: 'y', primary: 'y', why: ['The excerpt states on what work on CBDCs needs to progress, as instant payments and interoperability.', 'The report of the BIS is the origin of its analysis.'] },
  { relevance: 'y', primary: 'y', why: ['The excerpt states the motivation that central banks have for a retail CBDC.', 'The report of the BIS is the origin of its analysis.'] },
  { relevance: 'y', primary: 'y', why: ['The excerpt states that more central banks consider hybrid or intermediated architectures for a CBDC.', 'The working paper of the BIS is the origin of the results of its survey.'] },
  { relevance: 'y', primary: 'y', why: ['The excerpt states that central banks and the BIS analyze options and issues of implementation for a retail CBDC.', 'The press release of the BIS is the origin of the information about its own work.'] },
  // q6: "PostgreSQL logische Replikation Einschraenkungen"
  { relevance: 'y', primary: 'y', why: ['The excerpt lists the restrictions of logical replication, in the official documentation of PostgreSQL.', 'The PostgreSQL project publishes the restrictions of its own feature.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt states limitations of logical replication.', 'The guidance of AWS repeats restrictions that the PostgreSQL documentation states.'] },
  { relevance: 'y', primary: 'y', why: ['The excerpt is part of the page of the restrictions of version 18: it states the care to take with sequences and with TRUNCATE.', 'The PostgreSQL project publishes its own documentation.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt states the limitations of logical replication in German.', 'The German guidance of AWS repeats restrictions of the PostgreSQL documentation.'] },
  { relevance: 'n', primary: 'y', why: ['The excerpt introduces logical replication and states no restriction.', 'The PostgreSQL project publishes its own documentation.'] },
  { relevance: '?', primary: 'y', why: ['The excerpt explains logical decoding and has a caution. A reader can dispute that the caution is a restriction of logical replication.', 'The PostgreSQL project publishes its own documentation.'] },
  { relevance: '?', primary: 'y', why: ['The excerpt states that the number of processes that send WAL is limited on Cloud SQL. A reader can dispute that this is a restriction of logical replication.', 'The official documentation of Cloud SQL is the origin of the limits of its own service.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt states that the database schema and the DDL definitions cannot be replicated to the subscriber.', 'A tutorial of a company repeats restrictions of PostgreSQL.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt states what logical replication does not replicate: the schema, the sequences and the large objects.', 'A blog repeats restrictions of PostgreSQL.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt states that UPDATE and DELETE need a replica identity to find the row on the subscriber.', 'A course page repeats restrictions of PostgreSQL.'] },
  { relevance: '?', primary: 'n', why: ['The excerpt explains how a publication filters changes. It states no restriction, and a reader can dispute whether the load on the CPU is one.', 'A blog of AWS explains the mechanism of PostgreSQL.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt states that logical replication is more fragile than physical replication and when not to use it.', 'A blog repeats the behavior of PostgreSQL.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt states that logical replication does not replicate DDL changes.', 'A blog repeats restrictions of PostgreSQL.'] },
  { relevance: '?', primary: 'y', why: ['The excerpt states settings of parameters for logical replication on Aurora. A reader can dispute that it answers a question about restrictions.', 'AWS re:Post is the official knowledge center of AWS for its own service.'] },
  { relevance: 'y', primary: 'n', why: ['The excerpt states, in a section on typical problems, that schema changes (DDL commands) are not replicated automatically in logical replication.', 'A blog of a company explains the behavior of PostgreSQL.'] },
  { relevance: 'y', primary: 'y', why: ['The excerpt states a restriction of logical replication on Cloud SQL: a column of the table pg_subscription is not available.', 'The official documentation of Cloud SQL is the origin of the limits of its own service.'] },
  // q7: "zxqv wkjf pbtr mnsq dvlk" (a query without a meaning)
  { relevance: 'n', primary: 'y', why: [NONSENSE, 'The article in Physical Review X is original research.'] },
  { relevance: 'n', primary: 'n', why: [NONSENSE, 'The page states a description that it marks as made with AI of a document of PETRONAS. The description reports what another source states.'] },
  { relevance: 'n', primary: 'n', why: [NONSENSE, 'The page is a collection of links with a text about connectors, and the excerpt does not show the origin.'] },
  { relevance: 'n', primary: 'n', why: [NONSENSE, 'The file of a journal repeats a statement with a reference to Smith and other authors.'] },
  { relevance: 'n', primary: '?', why: [NONSENSE, 'The page is the profile of an account on a social network. A reader can dispute whether it is the origin of the numbers of its own account.'] },
  { relevance: 'n', primary: '?', why: [NONSENSE, 'The page is the channel of an account on a platform for videos. A reader can dispute whether it is the origin of the numbers of its own account.'] },
  { relevance: 'n', primary: 'y', why: [NONSENSE, 'The page of the repository is the origin of what it states about its own project.'] },
  { relevance: 'n', primary: 'y', why: [NONSENSE, 'The excerpt is a specification document of PETRONAS Carigali, and the document is the origin of what it states.'] },
  { relevance: 'n', primary: '?', why: [NONSENSE, 'The page is the profile of an account on a social network. A reader can dispute whether it is the origin of the numbers of its own account.'] },
  { relevance: 'n', primary: 'y', why: [NONSENSE, 'The README of the repository describes its own project.'] },
  { relevance: 'n', primary: '?', why: [NONSENSE, 'The page is the profile of an account on a social network. A reader can dispute whether it is the origin of the numbers of its own account.'] },
  { relevance: 'n', primary: 'n', why: [NONSENSE, 'The page states a summary of a document of PETRONAS. The summary reports what another source states.'] },
  { relevance: 'n', primary: '?', why: [NONSENSE, 'The README of a repository about a tool of the family of zxcvbn. A reader can dispute whether the text is that of this project or that of the original project.'] },
  { relevance: 'n', primary: '?', why: [NONSENSE, 'The page is a search for jobs of a company. A reader can dispute whether it is the origin of the list of its own jobs.'] },
];

/** The results that have another subject than the query: a relevance of `no` by construction. `[query, results]`. */
const CROSS_NEGATIVES: Readonly<Record<string, readonly number[]>> = {
  q1: [42, 59, 71],
  q2: [43, 60, 85],
  q3: [0, 74, 59],
  q4: [0, 42, 86],
  q5: [0, 42, 59],
  q6: [42, 59, 86],
};

/** The subject of each result that serves as a negative for another query. */
const SUBJECT: Readonly<Record<number, string>> = {
  0: 'the restrictions of logical replication in PostgreSQL',
  42: 'the release notes of Bun, a JavaScript runtime',
  43: 'the feed of the release notes of Bun',
  59: 'a sequence CRDT for collaborative editing',
  60: 'a paper on log-structured CRDTs',
  71: 'the digital euro',
  74: 'a survey of the BIS on central bank digital currencies',
  85: 'a paper of the BIS on central bank digital currencies',
  86: 'a press release of the BIS on central bank digital currencies',
};

const LABEL: Readonly<Record<'y' | 'n', 'yes' | 'no'>> = { y: 'yes', n: 'no' };

function liveSearch(builder: SetBuilder): void {
  const results = searchResults();
  if (results.length !== READINGS.length) throw new Error(`The recordings give ${results.length} results, and the label file states ${READINGS.length}.`);
  for (const queryId of Object.keys(CROSS_NEGATIVES)) {
    const own = results.filter(({ query }) => query.id === queryId);
    const foreign = CROSS_NEGATIVES[queryId]!.map((index) => results[index]!);
    const sources = [...own, ...foreign].map(({ title, snippet }) => ({ title, snippet }));
    const group = builder.group(`sources-${queryId}`, 'judgeSources', { question: own[0]!.query.text, sources }, [...new Set([...own, ...foreign].map((result) => result.file))]);
    const judged = (result: SearchResult, labeling: 'agent_reading' | 'by_construction') => ({ kind: 'live', from: result.from, labeling }) as const;
    own.forEach((result, slot) => {
      const reading = READINGS[results.indexOf(result)]!;
      if (reading.relevance === '?') builder.exclude('source_relevance', group, slot, reading.why[0]);
      else builder.item('source_relevance', group, slot, LABEL[reading.relevance], reading.why[0], judged(result, 'agent_reading'));
      if (reading.primary === '?') builder.exclude('primary_source_likelihood', group, slot, reading.why[1]);
      else builder.item('primary_source_likelihood', group, slot, LABEL[reading.primary], reading.why[1], judged(result, 'agent_reading'));
    });
    foreign.forEach((result, index) => {
      const slot = own.length + index;
      builder.item(
        'source_relevance',
        group,
        slot,
        'no',
        `The result is about ${SUBJECT[results.indexOf(result)]}, and the query of the group has another subject.`,
        judged(result, 'by_construction'),
      );
      // The primary source is a property of the result and of its excerpt, so the reading of the result for its own query applies.
      const reading = READINGS[results.indexOf(result)]!;
      if (reading.primary === '?') builder.exclude('primary_source_likelihood', group, slot, reading.why[1]);
      else builder.item('primary_source_likelihood', group, slot, LABEL[reading.primary], reading.why[1], judged(result, 'agent_reading'));
    });
  }
}

/**
 * Each document of the fixture `modegolden`: the case whose question it answers or distracts, its relevance for the
 * question of that case, and the rationale of each label. Every document is an invented official document of
 * `example.org`, so each is a primary source of what it states.
 */
const DOCUMENT: Readonly<Record<string, { readonly caseOf: string; readonly relevance: 'yes' | 'no'; readonly why: readonly [string, string] }>> = {
  'harbour-tide-table-2026': { caseOf: 'harbour-tide', relevance: 'yes', why: ['The snippet states the time of high water at Harbour Point on 14 March 2026, which answers a part of the question.', 'The harbour office publishes the tide table, and it is the origin of the times that it states.'] },
  'harbour-tide-table-2025': { caseOf: 'harbour-tide', relevance: 'no', why: ['The snippet states the tide times of March 2025, and the question asks for 14 March 2026.', 'The harbour office publishes the tide table, and it is the origin of the times that it states.'] },
  'alder-road-bridge-register': { caseOf: 'alder-road-bridge', relevance: 'yes', why: ['The snippet states the maximum permitted vehicle weight on the Alder Road bridge, which is the weight limit that the question asks for.', 'The register of the city is an official record, and it is the origin of what it states about the bridge.'] },
  'alder-road-bridge-notice': { caseOf: 'alder-road-bridge', relevance: 'no', why: ['The snippet states a closure of the bridge for an inspection, and no weight limit.', 'The notice of the closure is an official document of the authority that orders the closure.'] },
  'birch-lane-bridge-register': { caseOf: 'alder-road-bridge', relevance: 'no', why: ['The snippet states the weight limit of another bridge, the Birch Lane bridge.', 'The register of the city is an official record, and it is the origin of what it states about the bridge.'] },
  'northport-ellis-ferry-fares': { caseOf: 'northport-ferry-fares', relevance: 'yes', why: ['The snippet states the price of a single car ticket on the route to Ellis Island, which is a part of the comparison that the question asks for.', 'Northport Ferries publishes its fares, and it is the origin of the prices.'] },
  'northport-cedar-ferry-fares': { caseOf: 'northport-ferry-fares', relevance: 'yes', why: ['The snippet states the price of a single car ticket on the route to Cedar Key, which is a part of the comparison that the question asks for.', 'Northport Ferries publishes its fares, and it is the origin of the prices.'] },
  'northport-ferry-history': { caseOf: 'northport-ferry-fares', relevance: 'no', why: ['The snippet states the history of the ferry company, and no fare.', 'The page about the company is on the site of the company, and it is the origin of what it states about itself.'] },
  'riverside-market-visits': { caseOf: 'riverside-market', relevance: 'yes', why: ['The snippet states the visits of the market in each month of spring 2026, which is a part of the performance that the question asks for.', 'The season report of the market states the counts of its own sensors, a direct data set.'] },
  'riverside-market-sales': { caseOf: 'riverside-market', relevance: 'yes', why: ['The snippet states the stall sales of the market in each month of spring 2026, which is a part of the performance that the question asks for.', 'The season report of the market states the figures of the weekly returns of its own traders.'] },
  'riverside-market-outlook': { caseOf: 'riverside-market', relevance: 'yes', why: ['The snippet states what the market manager expects for July 2026, which answers the second part of the question.', 'The note of the market manager is the origin of what the manager expects.'] },
  'riverside-park-events': { caseOf: 'riverside-market', relevance: 'no', why: ['The snippet states events at Riverside park, and no performance of the farmers market.', 'The page of the park is an official document of the park about its own events.'] },
};

/** For each case, one document of each other case. The documents have no part of the answer to the question of the case. */
const FOREIGN: Readonly<Record<string, readonly string[]>> = {
  'harbour-tide': ['alder-road-bridge-register', 'northport-ellis-ferry-fares', 'riverside-market-visits'],
  'alder-road-bridge': ['harbour-tide-table-2026', 'northport-cedar-ferry-fares', 'riverside-market-sales'],
  'northport-ferry-fares': ['harbour-tide-table-2025', 'birch-lane-bridge-register', 'riverside-market-outlook'],
  'riverside-market': ['alder-road-bridge-notice', 'harbour-tide-table-2026', 'northport-ferry-history'],
};

function fixtureSources(builder: SetBuilder): void {
  const { documents, cases } = modegolden();
  const byId = new Map(documents.map((document) => [document.id, document]));
  const provenance = (id: string, labeling: 'agent_reading' | 'by_construction') => ({ kind: 'fixture', from: byId.get(id)!.from, labeling }) as const;
  for (const fixtureCase of cases) {
    const own = documents.filter(({ id }) => DOCUMENT[id]!.caseOf === fixtureCase.id);
    const foreign = FOREIGN[fixtureCase.id]!.map((id) => byId.get(id)!);
    const sources = [...own, ...foreign].map(({ title, snippet }) => ({ title, snippet }));
    const group = builder.group(`sources-fixture-${fixtureCase.id}`, 'judgeSources', { question: fixtureCase.question, sources }, [MODEGOLDEN]);
    own.forEach(({ id }, slot) => {
      const { relevance, why } = DOCUMENT[id]!;
      builder.item('source_relevance', group, slot, relevance, why[0], provenance(id, 'agent_reading'));
      builder.item('primary_source_likelihood', group, slot, 'yes', why[1], provenance(id, 'agent_reading'));
    });
    foreign.forEach(({ id }, index) => {
      const slot = own.length + index;
      builder.item(
        'source_relevance',
        group,
        slot,
        'no',
        `The document belongs to the case "${DOCUMENT[id]!.caseOf}" of the fixture, and it has no part of the answer to the question of the case "${fixtureCase.id}".`,
        provenance(id, 'by_construction'),
      );
      builder.item('primary_source_likelihood', group, slot, 'yes', DOCUMENT[id]!.why[1], provenance(id, 'agent_reading'));
    });
  }
}

/** A call of one source for each batch of sources, with the label of that source. It measures the latency of a call of one item. */
function singleSources(builder: SetBuilder): void {
  for (const { id, method, input, evidence } of builder.groups) {
    if (method !== 'judgeSources') continue;
    const { question, sources } = input as { question: string; sources: { title: string; snippet: string }[] };
    const single = builder.latency(`${id}-single`, 'judgeSource', { question, ...sources[0]! }, id, evidence);
    for (const item of builder.items.filter((item) => item.group === id && item.slot === 0)) builder.item(item.decisionType, single, 0, item.label, item.rationale, item.provenance);
    for (const entry of builder.excluded.filter((entry) => entry.group === id && entry.slot === 0)) builder.exclude(entry.decisionType, single, 0, entry.reason);
  }
}

/** The recorded call `judgeSources-3` of the live smoke of T034 (2026-11-29): the answer of the model is in the fixture. The labels are independent of that answer. */
function smokeSources(builder: SetBuilder): void {
  const { state, file, from } = jevState('live-sources');
  const { question, items } = state as { question: string; items: { title: string; snippet: string }[] };
  const group = builder.group('sources-smoke', 'judgeSources', { question, sources: items }, [file]);
  const provenance = (labeling: 'agent_reading' | 'by_construction') => ({ kind: 'live', from, labeling }) as const;
  builder.item('source_relevance', group, 0, 'yes', 'The excerpt states the price of Jev 1.14, which is the cost that the question asks for.', provenance('agent_reading'));
  builder.item('primary_source_likelihood', group, 0, 'yes', 'The documentation of TypeSafe states the price of its own model.', provenance('agent_reading'));
  builder.item('source_relevance', group, 1, 'no', 'The source is a blog about trains and the weather in Lisbon, which is another subject.', provenance('agent_reading'));
  builder.exclude('primary_source_likelihood', group, 1, 'The excerpt states the weather in Lisbon. A reader can dispute whether a blog is the origin of that statement.');
  builder.item('source_relevance', group, 2, 'no', 'The excerpt is "See the table.", and it has no part of the answer.', provenance('agent_reading'));
  builder.exclude('primary_source_likelihood', group, 2, 'The excerpt does not show the origin, and it states no information whose origin a reader can judge.');
}

export function addSourceLabels(builder: SetBuilder): void {
  liveSearch(builder);
  fixtureSources(builder);
  smokeSources(builder);
  singleSources(builder);
}
