const effortRanks = ["low", "medium", "high", "xhigh", "max"] as const;

const researchRequest =
  /ресерч|исследу|исследов|проанализ|анализ|сравни|разбер(?:и|ись|ите)|подробн|детальн|дотошн|досконально|найди все|перечитай|deep\s*research|research|analy[sz]e|investigate|compare|in[- ]depth|thorough/i;

// Hard requests get a higher reasoning effort; short chat and simple lookups keep the default.
export function isComplexRequest(request: string): boolean {
  return request.length >= 600 || researchRequest.test(request);
}

// Never lowers an effort the host configured above the complex-task level.
export function effortForRun(base: string, complexEffort: string, complex: boolean): string {
  if (!complex) return base;
  const baseRank = effortRanks.indexOf(base as (typeof effortRanks)[number]);
  const complexRank = effortRanks.indexOf(complexEffort as (typeof effortRanks)[number]);
  return baseRank > complexRank ? base : complexEffort;
}
