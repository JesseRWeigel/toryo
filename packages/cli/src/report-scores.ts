/** Render the export summary for reported scores, preserving the existing positive-score convention. */
export function renderScoreSummary(scores: readonly number[]): string[] {
  let count = 0;
  let sum = 0;
  let lowest = Infinity;
  let highest = -Infinity;

  for (const score of scores) {
    if (!Number.isFinite(score) || score <= 0 || score > 10) continue;
    count++;
    sum += score;
    lowest = Math.min(lowest, score);
    highest = Math.max(highest, score);
  }

  return [
    `| Average score | ${count > 0 ? `${(sum / count).toFixed(1)}/10` : 'Not scored'} |`,
    `| Score range | ${count > 0 ? `${lowest.toFixed(1)} — ${highest.toFixed(1)}` : 'Not scored'} |`,
  ];
}
