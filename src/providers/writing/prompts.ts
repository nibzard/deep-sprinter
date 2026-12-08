import type { ResearchMode } from '../../research/runs/index';
import { DATA_RULE, dataOf } from '../generation/prompts';
import type { GenerationMessage } from '../index';
import { WRITER_BUDGETS, desiredWords } from './limits';
import { writerContextBlocks, type WriterContext } from './context';

/**
 * The rules of the instructions of the writer. Each rule states one demand of the report. The text that the writer
 * receives contains each one (spec.md §2.3, §5.3, §6).
 */
export const WRITER_RULES = {
  synthesis:
    'Write one coherent Markdown report that answers the research question. Synthesize the evidence into one analysis. ' +
    'Do not concatenate the findings, do not copy their lists, and do not write one section for each finding.',
  title: 'Start with the title of the report as a heading of level 1, as in "# Title".',
  sections:
    'Then write a section with the heading "## Executive summary" and a section with the heading "## Direct answer". ' +
    'Write text in each of them.',
  structure:
    'The structure of the report follows the question: choose the sections that the question needs, and let their order ' +
    'and their number change from one report to the next. Do not use one fixed template for each report.',
  citations:
    'Cite each material factual claim in the sentence that states it, with the identifier of a source that supports it. ' +
    'The executive summary and the direct answer cite their facts in the same way as each other section. ' +
    'A citation is one identifier in square brackets, with a capital S: [S1]. Write two citations as two brackets: ' +
    '[S1] [S2]. A bracket with two identifiers, a range or a lowercase letter does not resolve: never write [S1, S2], ' +
    '[S1-S3] or [s1].',
  sources:
    'State a fact only when its passage in the context supports it. Cite a source only for such a statement, and cite ' +
    'only the identifiers of the citation index.',
  precision:
    'Match the evidence to the exact entity, version, date, and conditions in the question before generalizing. ' +
    'For time-window questions, count only events of the requested kind whose supported dates fall inside the requested window. ' +
    'Keep candidates with unconfirmed dates or event types out of the list of confirmed results. ' +
    'Put the strongest directly supported answer first. When precision is unavailable, state what the evidence can establish and what it leaves open.',
  addresses:
    'Do not write a link, an address in angle brackets or a bare address: never write "http://" or "https://". A ' +
    'citation in brackets is the only way to name a source.',
  recommendations:
    'A recommendation is not a fact. Start each recommendation with "Recommendation:" and cite the evidence that it ' +
    'rests on. The report must mark each recommendation as a recommendation, and never state it as a fact that the ' +
    'evidence found.',
  limits:
    'State the contradictions, the caveats and the missing evidence where they matter for the question. When the ' +
    'evidence does not settle a point, say so.',
  ownSections:
    'Do not write the sections "Sources", "Source list", "References", "Bibliography" or "Research date". The report ' +
    'gets them from the evidence record.',
  format:
    'Write Markdown only. Do not put the report in a code block. Write the report and nothing before it or after it.',
} as const;

/** The system message of the request of the writer. It is the same for each dossier, so that each request keeps the same start. */
export const WRITER_SYSTEM = `${(Object.values(WRITER_RULES) as readonly string[]).join(' ')} ${DATA_RULE}`;

/** The length that the instructions ask for: the desired report output of the mode (spec.md §2.4), in words. */
export function writerTask(mode: ResearchMode): string {
  const [least, most] = desiredWords(WRITER_BUDGETS[mode]);
  return `Write the report for the person who asked the research question. The report has about ${least} to ${most} words.`;
}

const REPAIR_TASK =
  'A check of the report that you wrote found the statements in the last block of data: the cited evidence does not ' +
  'support them, or it contradicts them. Write the report again. State the point of a statement only when a passage in ' +
  'the context supports it, and cite that passage. Leave out the statements that no passage supports. Change no other ' +
  'part of the report, and keep the tables and the calculations of the context as they are.';

/** The task of a targeted repair (spec.md §7.3). The statements are text that a model wrote, so they go in a block of data. */
export function repairTask(statements: readonly string[]): string {
  return `${dataOf([['statements that the checks of the claims found', statements.map((statement) => `- ${statement}`).join('\n')]])}\n${REPAIR_TASK}`;
}

/**
 * The messages of the request of the writer: the instructions, then the context of the dossier as blocks of data and
 * the task. A repair adds its statements after the task, in the same message: a provider can refuse two messages of
 * one role in a row.
 */
export function writerMessages(context: WriterContext, mode: ResearchMode, repair: readonly string[] = []): readonly GenerationMessage[] {
  const task = repair.length === 0 ? writerTask(mode) : `${writerTask(mode)}\n\n${repairTask(repair)}`;
  return [
    { role: 'system', content: WRITER_SYSTEM },
    { role: 'user', content: `${dataOf(writerContextBlocks(context))}\n${task}` },
  ];
}
