const assert = require('node:assert/strict');
const test = require('node:test');
const { estimatePerpetualLiquidationPrice: estimate } = require('../perpetual-risk-display');

const position = { quantity: '2', entry_price: '100', isolated_margin: '20', side: 'long' };
test('perpetual display liquidation threshold matches equity = maintenance margin', () => {
  for (const side of ['long', 'short']) {
    const price = estimate({ ...position, side }, '0.01');
    const equity = 20 + (side === 'long' ? 1 : -1) * (price - 100) * 2;
    assert.ok(Math.abs(equity - price * 2 * 0.01) < 1e-12);
  }
  assert.equal(estimate({ ...position, isolated_margin: '300' }, '0.01'), 0);
});

test('perpetual display does not invent missing or invalid maintenance margin', () => {
  for (const rate of [null, '', undefined, -1, 0.51, 'bad']) assert.equal(estimate(position, rate), null);
  assert.equal(estimate({ ...position, quantity: '0' }, 0.01), null);
  assert.equal(estimate({ ...position, side: 'unknown' }, 0.01), null);
});
