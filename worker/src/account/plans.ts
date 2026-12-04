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
};

export function planLimits(plan: string | null | undefined): PlanLimits {
  return PLANS[plan || "free"] ?? PLANS.free;
}
