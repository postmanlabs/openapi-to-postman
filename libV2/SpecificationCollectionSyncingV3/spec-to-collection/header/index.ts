import { IMPLICIT_HEADERS, V3KeyValue } from '../../shared';

/**
 * Carries the stored implicit headers (`Accept`, `Content-Type`) over to the specification-generated headers
 * that don't have them (same key, exact case). The specification doesn't generate them for every body or
 * response format, so this keeps them from being dropped. Mutates `latestHeaders`.
 * @param {V3KeyValue[] | undefined} storedHeaders - The stored headers
 * @param {V3KeyValue[] | undefined} latestHeaders - The specification-generated headers
 */
export function attachImplicitHeaders(
  storedHeaders: V3KeyValue[] | undefined,
  latestHeaders: V3KeyValue[] | undefined
): void {
  if (!storedHeaders || !latestHeaders) {
    return;
  }

  storedHeaders.forEach((storedHeader) => {
    if (typeof storedHeader?.key !== 'string' || !IMPLICIT_HEADERS.has(storedHeader.key)) {
      return;
    }

    const hasSameKey = latestHeaders.some((header) => {
      return header?.key === storedHeader.key;
    });

    if (!hasSameKey) {
      latestHeaders.push({ ...storedHeader });
    }
  });
}
