import {
  normalizeIntent,
  recoverPayer,
  intentHash,
  serializeIntent,
  imputePayDomain,
  INTENT_TYPES,
} from '@stapleport/pay-kit';

export { normalizeIntent, recoverPayer, imputePayDomain, INTENT_TYPES };
export const intentHashOf = (_cfg, intent) => intentHash(intent);
export const stringifyIntent = serializeIntent;
