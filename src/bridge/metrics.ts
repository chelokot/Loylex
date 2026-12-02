export type MetricGroup = "route" | "telegram" | "ingest" | "dreamdb" | "event_lag" | "status_edit";

type Histogram = { count: number; errors: number; buckets: Map<number, number> };

type Slow = { group: MetricGroup; name: string; milliseconds: number; at: string };

export type MetricSummary = {
  count: number;
  errors: number;
  p50: number;
  p95: number;
  p99: number;
};

const bucketsPerDoubling = 8;
const slowestKept = 50;

function bucket(milliseconds: number): number {
  return Math.ceil(Math.log2(Math.max(milliseconds, 0.01)) * bucketsPerDoubling);
}

function quantile(histogram: Histogram, fraction: number): number {
  const rank = Math.ceil(histogram.count * fraction);
  let seen = 0;
  for (const [index, count] of [...histogram.buckets].sort(([left], [right]) => left - right)) {
    seen += count;
    if (seen >= rank) return Math.round(2 ** (index / bucketsPerDoubling) * 100) / 100;
  }
  return 0;
}

export class Metrics {
  readonly #since = new Date().toISOString();
  readonly #histograms = new Map<MetricGroup, Map<string, Histogram>>();
  readonly #slowest: Slow[] = [];

  record(group: MetricGroup, name: string, milliseconds: number, failed = false): void {
    const histograms = this.#histograms.get(group) ?? new Map<string, Histogram>();
    this.#histograms.set(group, histograms);
    const histogram = histograms.get(name) ?? { count: 0, errors: 0, buckets: new Map() };
    histograms.set(name, histogram);
    histogram.count += 1;
    histogram.errors += failed ? 1 : 0;
    const index = bucket(milliseconds);
    histogram.buckets.set(index, (histogram.buckets.get(index) ?? 0) + 1);
    if (group === "ingest" || group === "event_lag" || group === "status_edit") return;
    const smallest = this.#slowest.at(-1);
    if (this.#slowest.length === slowestKept && smallest && smallest.milliseconds >= milliseconds)
      return;
    this.#slowest.push({ group, name, milliseconds, at: new Date().toISOString() });
    this.#slowest.sort((left, right) => right.milliseconds - left.milliseconds);
    this.#slowest.length = Math.min(this.#slowest.length, slowestKept);
  }

  async time<T>(group: MetricGroup, name: string, work: () => Promise<T>): Promise<T> {
    const started = performance.now();
    let failed = true;
    try {
      const result = await work();
      failed = false;
      return result;
    } finally {
      this.record(group, name, performance.now() - started, failed);
    }
  }

  snapshot(): {
    since: string;
    groups: Record<string, Record<string, MetricSummary>>;
    slowest: Slow[];
  } {
    return {
      since: this.#since,
      groups: Object.fromEntries(
        [...this.#histograms].map(([group, histograms]) => [
          group,
          Object.fromEntries(
            [...histograms].map(([name, histogram]) => [
              name,
              {
                count: histogram.count,
                errors: histogram.errors,
                p50: quantile(histogram, 0.5),
                p95: quantile(histogram, 0.95),
                p99: quantile(histogram, 0.99),
              },
            ]),
          ),
        ]),
      ),
      slowest: [...this.#slowest],
    };
  }
}
