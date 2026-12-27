import {z} from 'zod';

// Keep the height actually advertised by the source, including 1440/4320.
// Policies remain distinct from concrete, evidenced pixel heights.
export const sourceQualityInput=z.union([
  z.enum(['highest','lowest','provider-default']),
  z.string().regex(/^[1-9][0-9]{2,3}$/),
]);
