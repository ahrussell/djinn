// The part of Tinfoil's client the PWA uses. See README.md in this directory.

export interface VerificationReport {
  toJSON(): {
    steps: { layer: string; status: string }[];
    verified_facts: {
      config_repo?: string;
      code_digest?: string;
      code_tag?: string;
      freshness_expires_at?: string;
    };
    metadata: { verified_at: string; host: string };
  };
}

export class EnclaveHTTPClient {
  static create(
    enclave: string,
    trust: { kind: "repoPin"; repo: string },
    options?: { transport?: { kind: "ehbp" } },
  ): Promise<EnclaveHTTPClient>;
  readonly baseURL: URL | string;
  fetch(input: string | URL, init?: RequestInit): Promise<Response>;
  currentVerification(): VerificationReport;
}
