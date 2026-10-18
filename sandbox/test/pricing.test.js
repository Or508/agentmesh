import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { calculateTotal, subtotal } from '../src/pricing.js';

const cart = [
  { sku: 'KB-01', price: 120, quantity: 1 },
  { sku: 'MS-02', price: 40, quantity: 2 },
];

describe('pricing', () => {
  it('sums line items', () => {
    assert.equal(subtotal(cart), 200);
  });

  it('returns the subtotal when no coupon is applied', () => {
    assert.equal(calculateTotal(cart), 200);
  });

  it('applies percentage coupons as a percentage of the subtotal', () => {
    assert.equal(calculateTotal(cart, { type: 'percent', value: 10 }), 180);
  });

  it('never produces a negative total for fixed coupons', () => {
    const smallCart = [{ sku: 'ST-03', price: 20, quantity: 1 }];
    assert.equal(calculateTotal(smallCart, { type: 'fixed', value: 50 }), 0);
  });

  it('rejects unknown coupon types', () => {
    assert.throws(() => calculateTotal(cart, { type: 'bogus', value: 1 }), /Unknown coupon type/);
  });
});
