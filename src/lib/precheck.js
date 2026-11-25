import { evaluateProfit as kitEvaluateProfit } from '@stapleport/worker-kit';

export function evaluateProfit({ expectedNative, gasUnits, gasPrice, bufferX10 = 12n }) {
  return kitEvaluateProfit({ expectedNative, gasUnits, gasPriceWei: gasPrice, bufferX10 });
}

export { minOutFromQuote } from '@stapleport/worker-kit';

export { gasWithHeadroom } from '@stapleport/worker-kit';
