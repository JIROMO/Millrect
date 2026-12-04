// プランごとの上限。サーバー側の制御はすべてここを参照する。
// 有料プランを足すときはここに 1 行追加し、users.plan をそのキーに更新するだけでよい。

export type PlanLimits = {
  /** 同期できる合計容量（全プロジェクトの JSON の合計バイト数） */
  storageBytes: number;
  /** 同期できるプロジェクト数 */
  maxProjects: number;
  /** 1 プロジェクトの最大サイズ */
  maxProjectBytes: number;
  /** 1 プロジェクト内の参照画像の枚数 */
  maxImagesPerProject: number;
  /** 参照画像 1 枚の最大バイト数（デコード後） */
  maxImageBytes: number;
  /** 参照画像の長辺の最大ピクセル数 */
  maxImageEdge: number;
  /** 容量・数の上限なし（表示も「無制限」にする）。1 枚ごとの画像上限と 1 プロジェクトの物理上限は残す */
  unlimited?: boolean;
};

const MB = 1024 * 1024;

export const PLANS: Record<string, PlanLimits> = {
  free: {
    storageBytes: 100 * MB,
    maxProjects: 100,
    maxProjectBytes: 15 * MB,
    maxImagesPerProject: 10,
    maxImageBytes: 2 * MB,
    maxImageEdge: 2560,
  },
  // 運営者用。D1 で users.plan = 'unlimited' にしたアカウントだけが使う（申し込み導線は無い）
  unlimited: {
    storageBytes: Number.MAX_SAFE_INTEGER,
    maxProjects: Number.MAX_SAFE_INTEGER,
    // リクエスト本体の物理上限（sync.ts MAX_BODY_BYTES = 60MB）より少し小さく
    maxProjectBytes: 50 * MB,
    maxImagesPerProject: Number.MAX_SAFE_INTEGER,
    // 画像はクライアントが長辺2560px・2MBに縮めて送るので free と同じ
    maxImageBytes: 2 * MB,
    maxImageEdge: 2560,
    unlimited: true,
  },
};

export function planLimits(plan: string | null | undefined): PlanLimits {
  return PLANS[plan || "free"] ?? PLANS.free;
}
