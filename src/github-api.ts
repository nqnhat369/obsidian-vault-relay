import { base64ToBytes, bytesToBase64 } from "./crypto-git.ts";

export interface HttpRequestOptions {
  url: string;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  headers: Record<string, string>;
  body?: string;
}

export interface HttpResponseResult {
  status: number;
  headers: Record<string, string>;
  text: string;
  json: any;
}

export type HttpTransport = (req: HttpRequestOptions) => Promise<HttpResponseResult>;

export type RelayErrorKind =
  | "offline"
  | "auth"
  | "forbidden"
  | "rate-limit"
  | "not-found"
  | "branch-missing"
  | "conflict-ref"
  | "tree-truncated"
  | "api";

export class VaultRelayError extends Error {
  readonly kind: RelayErrorKind;
  readonly status?: number;

  constructor(kind: RelayErrorKind, message: string, status?: number) {
    super(message);
    this.name = "VaultRelayError";
    this.kind = kind;
    this.status = status;
  }
}

export interface RepoAccessReport {
  fullName: string;
  isPrivate: boolean;
  defaultBranch: string;
  canPush: boolean;
  rateRemaining: number | null;
  rateLimit: number | null;
}

export interface RemoteTreeSnapshot {
  isEmptyRepo: boolean;
  headCommitSha: string | null;
  baseTreeSha: string | null;
  files: Map<string, string>;
}

export interface GitHubRelayClientConfig {
  owner: string;
  repo: string;
  branch: string;
  pat: string;
  transport: HttpTransport;
}

export class GitHubRelayClient {
  private readonly owner: string;
  private readonly repo: string;
  private readonly branch: string;
  private readonly pat: string;
  private readonly transport: HttpTransport;

  constructor(cfg: GitHubRelayClientConfig) {
    this.owner = cfg.owner;
    this.repo = cfg.repo;
    this.branch = cfg.branch.trim() || "main";
    this.pat = cfg.pat.trim();
    this.transport = cfg.transport;
  }

  private get repoBase(): string {
    return `https://api.github.com/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}`;
  }

  private async request(
    method: HttpRequestOptions["method"],
    url: string,
    bodyObj?: unknown
  ): Promise<HttpResponseResult> {
    let res: HttpResponseResult;
    try {
      res = await this.transport({
        url,
        method,
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${this.pat}`,
          "X-GitHub-Api-Version": "2022-11-28",
          "Content-Type": "application/json"
        },
        body: bodyObj !== undefined ? JSON.stringify(bodyObj) : undefined
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new VaultRelayError(
        "offline",
        `Chưa có kết nối mạng hoặc 4G/Hotspot bị ngắt giữa chừng (${detail}). Dữ liệu máy này vẫn an toàn.`
      );
    }

    if (res.status === 401) {
      throw new VaultRelayError(
        "auth",
        "Access Token không hợp lệ hoặc đã hết hạn. Hãy kiểm tra lại trong Cài đặt Vault Relay.",
        401
      );
    }

    if (res.status === 403) {
      const remaining = this.headerValue(res.headers, "x-ratelimit-remaining");
      if (remaining === "0") {
        throw new VaultRelayError(
          "rate-limit",
          "Đã chạm giới hạn 5.000 yêu cầu/giờ của GitHub API. Hãy thử lại sau ít phút.",
          403
        );
      }
      throw new VaultRelayError(
        "forbidden",
        "Token chưa đủ quyền. Hãy bật quyền 'Contents: Read and write' cho đúng repo này trên GitHub.",
        403
      );
    }

    return res;
  }

  private headerValue(headers: Record<string, string>, lowerKey: string): string | null {
    for (const [k, v] of Object.entries(headers || {})) {
      if (k.toLowerCase() === lowerKey) return v;
    }
    return null;
  }

  async verifyRepoAccess(): Promise<RepoAccessReport> {
    const res = await this.request("GET", this.repoBase);
    if (res.status === 404) {
      throw new VaultRelayError(
        "not-found",
        `Không tìm thấy '${this.owner}/${this.repo}' (hoặc Token chưa được cấp quyền truy cập repo private này).`,
        404
      );
    }
    if (res.status >= 400) {
      throw new VaultRelayError("api", `GitHub trả về mã lỗi ${res.status}: ${res.text}`, res.status);
    }

    const data = res.json || {};
    const rem = this.headerValue(res.headers, "x-ratelimit-remaining");
    const lim = this.headerValue(res.headers, "x-ratelimit-limit");

    return {
      fullName: data.full_name || `${this.owner}/${this.repo}`,
      isPrivate: Boolean(data.private),
      defaultBranch: data.default_branch || "main",
      canPush: data.permissions ? Boolean(data.permissions.push) : true,
      rateRemaining: rem !== null ? Number(rem) : null,
      rateLimit: lim !== null ? Number(lim) : null
    };
  }

  async fetchRemoteSnapshot(): Promise<RemoteTreeSnapshot> {
    const encodedBranch = this.branch.split("/").map(encodeURIComponent).join("/");
    const refRes = await this.request("GET", `${this.repoBase}/git/ref/heads/${encodedBranch}`);

    if (refRes.status === 409) {
      return { isEmptyRepo: true, headCommitSha: null, baseTreeSha: null, files: new Map() };
    }

    if (refRes.status === 404) {
      const repoRes = await this.request("GET", this.repoBase);
      if (repoRes.status === 404) {
        throw new VaultRelayError(
          "not-found",
          `Không tìm thấy repo '${this.owner}/${this.repo}' hoặc Token chưa được chọn đúng repo này.`,
          404
        );
      }
      if (repoRes.status >= 400) {
        throw new VaultRelayError("api", `GitHub trả về mã lỗi ${repoRes.status}`, repoRes.status);
      }
      const repoInfo = repoRes.json || {};
      if (!repoInfo.size || Number(repoInfo.size) === 0) {
        return { isEmptyRepo: true, headCommitSha: null, baseTreeSha: null, files: new Map() };
      }
      const defBranch = repoInfo.default_branch || "main";
      if (defBranch !== this.branch) {
        throw new VaultRelayError(
          "branch-missing",
          `Nhánh '${this.branch}' chưa tồn tại trên GitHub (nhánh mặc định của repo là '${defBranch}'). Hãy kiểm tra lại mục Nhánh trong Cài đặt.`,
          404
        );
      }
      return { isEmptyRepo: true, headCommitSha: null, baseTreeSha: null, files: new Map() };
    }

    if (refRes.status >= 400) {
      throw new VaultRelayError("api", `Không đọc được nhánh '${this.branch}' (HTTP ${refRes.status}).`, refRes.status);
    }

    const headCommitSha: string = refRes.json?.object?.sha;
    if (!headCommitSha) {
      throw new VaultRelayError("api", "Phản hồi GitHub thiếu mã SHA của commit đầu nhánh.");
    }

    const commitRes = await this.request("GET", `${this.repoBase}/git/commits/${headCommitSha}`);
    if (commitRes.status >= 400) {
      throw new VaultRelayError("api", `Không đọc được commit '${headCommitSha.slice(0, 7)}' (HTTP ${commitRes.status}).`);
    }
    const baseTreeSha: string = commitRes.json?.tree?.sha;

    const treeRes = await this.request("GET", `${this.repoBase}/git/trees/${baseTreeSha}?recursive=1`);
    if (treeRes.status >= 400) {
      throw new VaultRelayError("api", `Không quét được cây thư mục GitHub (HTTP ${treeRes.status}).`);
    }
    if (treeRes.json?.truncated) {
      // shortcut: GitHub recursive tree caps at 100,000 entries / 7 MB, upgrade to sub-tree walking if vault exceeds 100k files
      throw new VaultRelayError(
        "tree-truncated",
        "Repo có hơn 100.000 file khiến GitHub cắt bớt danh sách cây thư mục. Đã dừng an toàn để tránh xoá nhầm dữ liệu."
      );
    }

    const files = new Map<string, string>();
    for (const entry of treeRes.json?.tree || []) {
      if (entry && entry.type === "blob" && typeof entry.path === "string" && typeof entry.sha === "string") {
        files.set(entry.path, entry.sha);
      }
    }

    return {
      isEmptyRepo: false,
      headCommitSha,
      baseTreeSha,
      files
    };
  }

  async downloadBlob(sha: string): Promise<Uint8Array> {
    const res = await this.request("GET", `${this.repoBase}/git/blobs/${sha}`);
    if (res.status >= 400 || typeof res.json?.content !== "string") {
      throw new VaultRelayError("api", `Không tải được nội dung blob ${sha.slice(0, 7)} (HTTP ${res.status}).`, res.status);
    }
    return base64ToBytes(res.json.content);
  }

  async uploadBlob(bytes: Uint8Array): Promise<string> {
    const res = await this.request("POST", `${this.repoBase}/git/blobs`, {
      content: bytesToBase64(bytes),
      encoding: "base64"
    });
    if (res.status >= 400 || typeof res.json?.sha !== "string") {
      throw new VaultRelayError("api", `Không tải lên được blob (HTTP ${res.status}: ${res.text.slice(0, 120)}).`, res.status);
    }
    return res.json.sha;
  }

  /**
   * GitHub Git Data API rejects empty repos (0 commits) with 409.
   * Bootstrapping the very first file via Contents API initializes the branch cleanly.
   */
  async bootstrapEmptyRepoFirstFile(
    path: string,
    bytes: Uint8Array,
    message: string
  ): Promise<{ commitSha: string; treeSha: string; blobSha: string }> {
    const encodedPath = path.split("/").map(encodeURIComponent).join("/");
    const res = await this.request("PUT", `${this.repoBase}/contents/${encodedPath}`, {
      message,
      content: bytesToBase64(bytes),
      branch: this.branch
    });
    if (res.status >= 400) {
      throw new VaultRelayError(
        "api",
        `Không thể khởi tạo commit đầu tiên cho repo trống (HTTP ${res.status}: ${res.text.slice(0, 120)}).`,
        res.status
      );
    }
    const commitSha: string = res.json?.commit?.sha;
    const blobSha: string = res.json?.content?.sha;
    let treeSha: string | undefined = res.json?.commit?.tree?.sha;

    if (!treeSha && commitSha) {
      const cRes = await this.request("GET", `${this.repoBase}/git/commits/${commitSha}`);
      treeSha = cRes.json?.tree?.sha;
    }

    if (!commitSha || !treeSha || !blobSha) {
      throw new VaultRelayError("api", "Phản hồi khởi tạo repo trống thiếu thông tin commit/tree.");
    }
    return { commitSha, treeSha, blobSha };
  }

  async commitTreeAtomically(params: {
    headCommitSha: string;
    baseTreeSha: string;
    upserts: ReadonlyArray<{ path: string; sha: string }>;
    deletions: readonly string[];
    message: string;
  }): Promise<string> {
    const treeEntries: Array<{ path: string; mode: string; type: string; sha: string | null }> = [];
    for (const u of params.upserts) {
      treeEntries.push({ path: u.path, mode: "100644", type: "blob", sha: u.sha });
    }
    for (const delPath of params.deletions) {
      treeEntries.push({ path: delPath, mode: "100644", type: "blob", sha: null });
    }

    const treeRes = await this.request("POST", `${this.repoBase}/git/trees`, {
      base_tree: params.baseTreeSha,
      tree: treeEntries
    });
    if (treeRes.status === 422) {
      throw new VaultRelayError("conflict-ref", "Một số blob đệm trên GitHub đã hết hạn hoặc đường dẫn không hợp lệ.", 422);
    }
    if (treeRes.status >= 400 || typeof treeRes.json?.sha !== "string") {
      throw new VaultRelayError("api", `Không tạo được cây commit GitHub (HTTP ${treeRes.status}).`, treeRes.status);
    }

    const commitRes = await this.request("POST", `${this.repoBase}/git/commits`, {
      message: params.message,
      tree: treeRes.json.sha,
      parents: [params.headCommitSha]
    });
    if (commitRes.status >= 400 || typeof commitRes.json?.sha !== "string") {
      throw new VaultRelayError("api", `Không tạo được commit trên GitHub (HTTP ${commitRes.status}).`, commitRes.status);
    }

    const newCommitSha: string = commitRes.json.sha;
    const encodedBranch = this.branch.split("/").map(encodeURIComponent).join("/");
    const refRes = await this.request("PATCH", `${this.repoBase}/git/refs/heads/${encodedBranch}`, {
      sha: newCommitSha,
      force: false
    });

    if (refRes.status === 422) {
      throw new VaultRelayError(
        "conflict-ref",
        "Thiết bị khác vừa đẩy commit mới lên GitHub ngay lúc bạn đang đồng bộ. Hãy bấm Đồng bộ lại để gộp an toàn!",
        422
      );
    }
    if (refRes.status >= 400) {
      throw new VaultRelayError("api", `Không cập nhật được nhánh '${this.branch}' (HTTP ${refRes.status}).`, refRes.status);
    }

    return newCommitSha;
  }
}
