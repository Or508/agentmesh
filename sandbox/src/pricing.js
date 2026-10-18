const round = (value) => Math.round(value * 100) / 100;

export function subtotal(items) {
  return round(items.reduce((sum, item) => sum + item.price * item.quantity, 0));
}

export function calculateTotal(items, coupon) {
  const base = subtotal(items);
  if (!coupon) return base;

  switch (coupon.type) {
    case 'percent':
      return round(base - coupon.value);
    case 'fixed':
      return round(base - coupon.value);
    default:
      throw new Error(`Unknown coupon type: ${coupon.type}`);
  }
}
