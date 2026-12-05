import { z } from 'zod';

/**
 * The listing-photo upload carries a file and nothing else.
 *
 * `strictObject` makes an unexpected text field a 400 rather than something
 * multer silently tolerates: its field-count limit bounds how many fields can
 * arrive, not whether the ones that did belong to this endpoint. An empty object
 * is the whole contract here, so anything else is a caller error worth reporting.
 */
export const emptyProductPhotoBody = z.strictObject({});
