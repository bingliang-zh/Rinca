export const engineEndpointId = (enrollmentId: string): string => `engine:${enrollmentId}`;

export function engineEnrollmentId(endpointId: string): string | null {
  return /^engine:([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/.exec(endpointId)?.[1] ?? null;
}
