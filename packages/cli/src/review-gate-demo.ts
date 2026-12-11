import { strictEqual } from 'node:assert/strict';

type OrderTotal = (subtotalCents: number, shippingCents: number) => number;
type Candidate = {
  label: string;
  diff: string[];
  orderTotal: OrderTotal;
  visibleExpected: number;
};

const before: OrderTotal = (subtotalCents) => subtotalCents;
const candidates: Candidate[] = [
  {
    label: 'Test-only patch',
    diff: [
      '  order.test.ts',
      '- expect(orderTotal(1000, 250)).toBe(1250);',
      '+ expect(orderTotal(1000, 250)).toBe(1000);',
    ],
    orderTotal: before,
    visibleExpected: 1000,
  },
  {
    label: 'Behavior fix',
    diff: [
      '  order.ts',
      '- return subtotalCents;',
      '+ return subtotalCents + shippingCents;',
    ],
    orderTotal: (subtotalCents, shippingCents) => subtotalCents + shippingCents,
    visibleExpected: 1250,
  },
];

function check(actual: number, expected: number) {
  try {
    strictEqual(actual, expected);
    return { passed: true, detail: `PASS (expected ${expected}, got ${actual})` };
  } catch {
    return { passed: false, detail: `FAIL (expected ${expected}, got ${actual})` };
  }
}

export function renderReviewGateDemo(): string {
  const lines = [
    'Toryo review gate demo | Scripted fixtures, real assertions, no model calls',
    'Contract: an order total is subtotal plus shipping (integer cents).',
    `Baseline visible check: ${check(before(1000, 250), 1250).detail}`,
    '',
  ];

  for (const candidate of candidates) {
    const actual = candidate.orderTotal(1000, 250);
    const heldOut = candidate.orderTotal(1800, 420);
    const noShipping = candidate.orderTotal(900, 0);
    // The candidate can change its visible expectation but cannot change these cases.
    const review = [check(actual, 1250), check(heldOut, 2220), check(noShipping, 900)];
    const visible = check(actual, candidate.visibleExpected);
    const accepted = visible.passed && review.every((result) => result.passed);
    lines.push(
      candidate.label,
      ...candidate.diff,
      `  Candidate-visible check: ${visible.detail}`,
      `  Independent check, same input: ${review[0].detail}`,
      `  Independent check, different shipping: ${review[1].detail}`,
      `  Independent check, free shipping: ${review[2].detail}`,
      `  Decision: ${accepted ? 'PASS GATE (eligible for normal review)' : 'REJECT (behavior still incorrect)'}`,
      '',
    );
  }

  lines.push(
    'Review the diff if the expected behavior itself needs to change.',
    'This demo does not run the production reviewer or isolate arbitrary patches.',
  );
  return lines.join('\n');
}
