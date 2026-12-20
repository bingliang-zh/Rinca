export const compatEndpointId = (enrollmentId: string): string => `device-compat:${enrollmentId}`;

export function compatEnrollmentId(endpointId: string): string | null {
  return /^device-compat:([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/.exec(endpointId)?.[1] ?? null;
}
