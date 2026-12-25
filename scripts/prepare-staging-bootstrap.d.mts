export function hashOwnerPin(pin: string, saltHex?: string): string;
export function buildBootstrapSql(env: Record<string, string | undefined>, saltHex: string): string;
export function buildWranglerConfig(databaseId: string, accountId: string): string;
export function prepare(env: Record<string, string | undefined>, directory?: string): {
  businessSlug: string;
  businessId: string;
};
