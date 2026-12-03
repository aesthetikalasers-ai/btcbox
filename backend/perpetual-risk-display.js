// Read-only estimate matching the threshold in 0047_perpetual_liquidation_accounting_closure_v1.sql.
// The clearance transaction remains authoritative (including funding settlement).
function decimal(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
  const result = Number(value);
  return Number.isFinite(result) ? result : null;
}

function estimatePerpetualLiquidationPrice(position, maintenanceMarginRate) {
  const q = decimal(position.quantity);
  const entry = decimal(position.entry_price);
  const margin = decimal(position.isolated_margin);
  const rate = decimal(maintenanceMarginRate);
  if (q === null || q <= 0 || entry === null || entry <= 0 || margin === null || margin < 0 ||
      rate === null || rate < 0 || rate > 0.5 || !['long', 'short'].includes(position.side)) return null;
  const direction = position.side === 'long' ? 1 : -1;
  const threshold = (entry * q - direction * margin) / (q * (1 - direction * rate));
  return Number.isFinite(threshold) ? Math.max(0, threshold) : null;
}

module.exports = { estimatePerpetualLiquidationPrice };
