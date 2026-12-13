export interface VercelAPIResponse {
  deployments?: { uid: string; name: string }[];
  id?: string;
  readyState?: string;
}
