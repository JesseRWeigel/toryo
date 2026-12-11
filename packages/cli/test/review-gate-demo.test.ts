import { describe, expect, it } from 'vitest';
import { renderReviewGateDemo } from '../src/review-gate-demo.js';

describe('scripted review gate', () => {
  const report = renderReviewGateDemo();
  const [before, comparison] = report.split('Test-only patch\n');
  const [testOnly, behaviorFix] = comparison.split('Behavior fix\n');

  it('exposes the starting bug and identifies demo limits', () => {
    expect(before).toContain('Baseline visible check: FAIL (expected 1250, got 1000)');
    expect(report).toContain('does not run the production reviewer');
  });

  it('rejects a green candidate check that only changes the expectation', () => {
    expect(testOnly).toContain('+ expect(orderTotal(1000, 250)).toBe(1000)');
    expect(testOnly).toContain('Candidate-visible check: PASS');
    expect(testOnly).toContain('Independent check, same input: FAIL (expected 1250, got 1000)');
    expect(testOnly).toContain('Independent check, different shipping: FAIL (expected 2220, got 1800)');
    expect(testOnly).toContain('Decision: REJECT');
  });

  it('lets the actual fix pass the unchanged independent checks', () => {
    expect(behaviorFix).toContain('+ return subtotalCents + shippingCents');
    expect(behaviorFix).toContain('Candidate-visible check: PASS');
    expect(behaviorFix).toContain('Independent check, same input: PASS (expected 1250, got 1250)');
    expect(behaviorFix).toContain('Independent check, different shipping: PASS (expected 2220, got 2220)');
    expect(behaviorFix).toContain('Independent check, free shipping: PASS (expected 900, got 900)');
    expect(behaviorFix).toContain('Decision: PASS GATE');
  });
});
