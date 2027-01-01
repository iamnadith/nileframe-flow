export type Env = { DB: ReturnType<typeof import('./database').database>; SETUP_KEY: string; ENCRYPTION_KEY: string; PUBLIC_ORIGIN: string;
  ALLOW_LOOPBACK?: string; NILEFRAME_DASHBOARD_URL?: string; GITHUB_CLIENT_ID?: string; GITHUB_CLIENT_SECRET?: string;
  AUTH_RESEND_KEY?: string; AUTH_EMAIL_FROM?: string; AUTH_GOOGLE_ID?:string; AUTH_GOOGLE_SECRET?:string };
export type ContextEnv = { Bindings: Env; Variables: { member?: import('../lib/flow-access').DashboardMember; staleDashboardConnection?:string; session: string; account: string; workerPurpose:'browse'|'transfer';workerShared:boolean;workerRun:string|null;credential:string } };
export type Job = { id: string; asset_id: string; upload_id: string; source_url: string; source_key: string; title: string;
  reference_code: string; panel_id: string; status: string; stage: string; generation: number; claim_hash: string | null;
  lease_until: number | null; media_id: string | null; object_key: string | null; sha256: string | null; quality: string;
  bytes: number; uploaded_bytes:number; total_bytes: number | null; metadata: string; kind: string; attempts: number; max_attempts:number; metadata_version:number; metadata_revision:number|null; metadata_synced_version:number; account_id: string | null };
