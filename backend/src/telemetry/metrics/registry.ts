export type Labels = Readonly<Record<string, string>>;

const DURATION_BUCKETS = [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300];

interface CounterSeries {
  labels: Labels;
  value: number;
}

interface HistogramSeries {
  labels: Labels;
  buckets: number[];
  sum: number;
  count: number;
}

interface GaugeSeries {
  labels: Labels;
  value: number;
}

/** In-process Prometheus registry. Scraped as text exposition 0.0.4. */
export class MetricRegistry {
  private readonly counters = new Map<
    string,
    { help: string; series: Map<string, CounterSeries> }
  >();
  private readonly histograms = new Map<
    string,
    { help: string; bounds: number[]; series: Map<string, HistogramSeries> }
  >();
  private readonly gauges = new Map<string, { help: string; series: Map<string, GaugeSeries> }>();

  counter(name: string, help: string): Counter {
    let family = this.counters.get(name);
    if (!family) {
      family = { help, series: new Map() };
      this.counters.set(name, family);
    }
    return new Counter(family.series);
  }

  histogram(name: string, help: string, bounds: readonly number[] = DURATION_BUCKETS): Histogram {
    let family = this.histograms.get(name);
    if (!family) {
      family = { help, bounds: [...bounds].sort((a, b) => a - b), series: new Map() };
      this.histograms.set(name, family);
    }
    return new Histogram(family.bounds, family.series);
  }

  gauge(name: string, help: string): Gauge {
    let family = this.gauges.get(name);
    if (!family) {
      family = { help, series: new Map() };
      this.gauges.set(name, family);
    }
    return new Gauge(family.series);
  }

  /** Prometheus text exposition. Families are emitted even before the first sample. */
  render(): string {
    const lines: string[] = [];
    for (const [name, family] of this.counters) {
      lines.push(`# HELP ${name} ${family.help}`);
      lines.push(`# TYPE ${name} counter`);
      for (const series of sorted(family.series)) {
        lines.push(`${name}${formatLabels(series.labels)} ${formatNumber(series.value)}`);
      }
    }
    for (const [name, family] of this.gauges) {
      lines.push(`# HELP ${name} ${family.help}`);
      lines.push(`# TYPE ${name} gauge`);
      for (const series of sorted(family.series)) {
        lines.push(`${name}${formatLabels(series.labels)} ${formatNumber(series.value)}`);
      }
    }
    for (const [name, family] of this.histograms) {
      lines.push(`# HELP ${name} ${family.help}`);
      lines.push(`# TYPE ${name} histogram`);
      for (const series of sorted(family.series)) {
        for (let index = 0; index < family.bounds.length; index++) {
          const bound = family.bounds[index];
          const count = series.buckets[index] ?? 0;
          lines.push(
            `${name}_bucket${formatLabels({ ...series.labels, le: formatNumber(bound ?? 0) })} ${count}`,
          );
        }
        lines.push(
          `${name}_bucket${formatLabels({ ...series.labels, le: '+Inf' })} ${series.count}`,
        );
        lines.push(`${name}_sum${formatLabels(series.labels)} ${formatNumber(series.sum)}`);
        lines.push(`${name}_count${formatLabels(series.labels)} ${series.count}`);
      }
    }
    return lines.length ? `${lines.join('\n')}\n` : '';
  }

  reset(): void {
    for (const family of this.counters.values()) family.series.clear();
    for (const family of this.gauges.values()) family.series.clear();
    for (const family of this.histograms.values()) family.series.clear();
  }

  readCounter(name: string): Array<{ labels: Labels; value: number }> {
    const family = this.counters.get(name);
    if (!family) return [];
    return [...family.series.values()].map((series) => ({
      labels: { ...series.labels },
      value: series.value,
    }));
  }

  readHistogram(name: string): Array<{ labels: Labels; count: number; sum: number }> {
    const family = this.histograms.get(name);
    if (!family) return [];
    return [...family.series.values()].map((series) => ({
      labels: { ...series.labels },
      count: series.count,
      sum: series.sum,
    }));
  }
}

class Counter {
  constructor(private readonly series: Map<string, CounterSeries>) {}

  inc(labels: Labels, by = 1): void {
    if (by <= 0) return;
    const key = seriesKey(labels);
    const current = this.series.get(key) ?? { labels, value: 0 };
    current.value += by;
    this.series.set(key, current);
  }
}

class Gauge {
  constructor(private readonly series: Map<string, GaugeSeries>) {}

  set(labels: Labels, value: number): void {
    if (!Number.isFinite(value)) return;
    const key = seriesKey(labels);
    this.series.set(key, { labels: { ...labels }, value });
  }

  inc(labels: Labels, by = 1): void {
    if (!Number.isFinite(by) || by === 0) return;
    const key = seriesKey(labels);
    const current = this.series.get(key)?.value ?? 0;
    this.set(labels, current + by);
  }

  dec(labels: Labels, by = 1): void {
    this.inc(labels, -by);
  }
}

class Histogram {
  constructor(
    private readonly bounds: number[],
    private readonly series: Map<string, HistogramSeries>,
  ) {}

  observe(labels: Labels, value: number): void {
    const observed = Number.isFinite(value) ? Math.max(0, value) : 0;
    const key = seriesKey(labels);
    const current = this.series.get(key) ?? {
      labels,
      buckets: this.bounds.map(() => 0),
      sum: 0,
      count: 0,
    };
    for (let index = 0; index < this.bounds.length; index++) {
      const bound = this.bounds[index];
      if (bound !== undefined && observed <= bound) {
        current.buckets[index] = (current.buckets[index] ?? 0) + 1;
      }
    }
    current.sum += observed;
    current.count += 1;
    this.series.set(key, current);
  }
}

export const metricsRegistry = new MetricRegistry();

function seriesKey(labels: Labels): string {
  return Object.keys(labels)
    .sort()
    .map((key) => `${key}=${labels[key]}`)
    .join('\0');
}

function formatLabels(labels: Labels): string {
  const parts = Object.keys(labels)
    .sort()
    .map((key) => `${key}="${escapeLabel(labels[key] ?? '')}"`);
  return parts.length ? `{${parts.join(',')}}` : '';
}

function escapeLabel(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
}

function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return '0';
  return String(value);
}

function sorted<T extends { labels: Labels }>(series: Map<string, T>): T[] {
  return [...series.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, value]) => value);
}
