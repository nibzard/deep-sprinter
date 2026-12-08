import type { ReactElement } from 'react';
import type { ChartVisual, FindingCard, Visual } from '../../lib/research-contract';
import { displayVisual, sourceHref } from '../../lib/render-catalog';

export const VISIBLE_FINDING_LIMIT = 10;

function EvidenceChart({ chart, points, unit }: ChartVisual): ReactElement {
  const width = 300;
  const height = 100;
  const padding = 5;
  const scale = Math.max(...points.map(({ value }) => Math.abs(value))) || 1;
  const values = points.map(({ value }) => value / scale);
  const low = Math.min(0, ...values);
  const high = Math.max(0, ...values);
  const y = (value: number): number => padding + (high - value) / (high - low || 1) * (height - 2 * padding);
  const step = width / points.length;
  const coordinates = values.map((value, index) => ({ x: (index + 0.5) * step, y: y(value) }));
  const baseline = y(0);
  const barWidth = Math.min(45, step * 0.6);

  return (
    <figure className="evidence-chart">
      <figcaption>{chart === 'bar' ? 'Bar chart' : 'Line chart'} · {unit}</figcaption>
      <svg viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
        <line x1="0" y1={baseline} x2={width} y2={baseline} className="chart-axis" />
        {chart === 'bar'
          ? coordinates.map(({ x, y }, index) => (
            <rect key={index} x={x - barWidth / 2} y={Math.min(y, baseline)} width={barWidth} height={Math.abs(y - baseline)} />
          ))
          : <>
            <polyline points={coordinates.map(({ x, y }) => `${x},${y}`).join(' ')} />
            {coordinates.map(({ x, y }, index) => <circle key={index} cx={x} cy={y} r="2.5" />)}
          </>}
      </svg>
      <dl className="visual-values">
        {points.map(({ label, value }, index) => <div key={index}><dt>{label}</dt><dd>{value}</dd></div>)}
      </dl>
    </figure>
  );
}

function VisualContent({ visual, title }: { visual: Visual; title: string }): ReactElement | null {
  switch (visual.kind) {
    case 'finding':
    case 'uncertainty': return null;
    case 'metric': return (
      <dl className="metric-value">
        <dt>{visual.label}</dt>
        <dd>{visual.value} <small>{visual.unit}</small></dd>
        {visual.asOf && <dd className="metric-date">{visual.asOf}</dd>}
      </dl>
    );
    case 'comparison': return (
      <dl className="visual-values">
        {visual.entries.map(({ label, value }, index) => <div key={index}><dt>{label}</dt><dd>{value}</dd></div>)}
      </dl>
    );
    case 'chart': return <EvidenceChart kind="chart" chart={visual.chart} points={visual.points} unit={visual.unit} />;
    case 'table': return (
      <div className="table-scroll" role="region" aria-label={title} tabIndex={0}>
        <table aria-label={title}>
          <thead><tr>{visual.columns.map((column, index) => <th key={index} scope="col">{column}</th>)}</tr></thead>
          <tbody>{visual.rows.map((row, index) => (
            <tr key={index}>{row.map((cell, column) => <td key={column}>{cell}</td>)}</tr>
          ))}</tbody>
        </table>
      </div>
    );
  }
}

const KIND_LABELS: Record<Visual['kind'], string> = {
  finding: 'Finding',
  metric: 'Metric',
  comparison: 'Comparison',
  chart: 'Chart',
  table: 'Table',
  uncertainty: 'Uncertainty',
};

function Finding({ card, visual }: { card: FindingCard; visual: Visual }): ReactElement {
  const sources = Array.isArray(card.sources) ? card.sources.flatMap((source) => {
    const href = sourceHref(source?.url);
    return href && typeof source.title === 'string' ? [{ id: source.id, title: source.title, href }] : [];
  }) : [];

  return (
    <article className="finding-card" data-kind={visual.kind}>
      <div className="finding-meta">
        <span>{KIND_LABELS[visual.kind]}</span>
        {card.status === 'open' && <span className="finding-status">Preliminary</span>}
        {card.status === 'contested' && <span className="finding-status">Disputed</span>}
      </div>
      <h3>{card.title}</h3>
      <p>{card.summary}</p>
      <VisualContent visual={visual} title={card.title} />
      {sources.length > 0 && (
        <ul className="finding-sources" aria-label="Sources">
          {sources.map(({ id, title, href }) => (
            <li key={id}>
              <a href={href} target="_blank" rel="noreferrer" aria-label={`${title} (opens in a new tab)`}>
                <span>{title}</span> <span aria-hidden="true">↗</span>
              </a>
            </li>
          ))}
        </ul>
      )}
    </article>
  );
}

export function Findings({ findings, limit = VISIBLE_FINDING_LIMIT }: {
  findings: readonly FindingCard[];
  limit?: number;
}): ReactElement | null {
  const cards: ReactElement[] = [];
  /** The findings of the list that this view can show. The count of the section states them when `limit` leaves a part out. */
  let count = 0;
  for (const card of findings) {
    if (card.status === 'refuted' || typeof card.title !== 'string' || typeof card.summary !== 'string') continue;
    const visual = displayVisual(card);
    if (visual === null) continue;
    count += 1;
    if (cards.length < limit) cards.push(<Finding key={card.id} card={card} visual={visual} />);
  }
  return cards.length > 0 ? (
    <section className="findings" aria-labelledby="findings-heading">
      <div className="section-heading">
        <h2 id="findings-heading">Findings</h2>
        <span className="section-count">{cards.length < count ? `${cards.length} of ${count}` : count}</span>
      </div>
      <div className="findings-grid">{cards}</div>
    </section>
  ) : null;
}
