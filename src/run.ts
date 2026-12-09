import { readApkInfo } from "./apk.ts";
import type { ApkInfo } from "./apk.ts";
import type { Config } from "./config.ts";
import { STORE_NAMES } from "./config.ts";
import type { Http } from "./http.ts";
import { HonorStore } from "./stores/honor.ts";
import { HuaweiStore } from "./stores/huawei.ts";
import { OppoStore } from "./stores/oppo.ts";
import { CONSOLE_URLS } from "./stores/types.ts";
import type { AuditState, CheckContext, RemoteState, Store, StoreContext, StoreName } from "./stores/types.ts";
import { VivoStore } from "./stores/vivo.ts";
import { XiaomiStore } from "./stores/xiaomi.ts";

export type Mode = "status" | "check" | "submit";

export interface RunOptions {
    mode: Mode;
    config: Config;
    /** 更新说明，submit 时必填 */
    notes?: string;
    /** 只做本地校验，不发任何网络请求 */
    dryRun?: boolean;
    http: Http;
    log: (message: string) => void;
    sleep?: (ms: number) => Promise<void>;
    /** 测试用：替换读 APK 和创建商店实例的方式 */
    readApk?: (path: string) => Promise<ApkInfo>;
    createStore?: (name: StoreName, config: Config) => Store;
}

export interface StoreReport {
    store: StoreName;
    ok: boolean;
    /** 已完成到哪一步 */
    stage: "local" | "check" | "submit";
    /** status 不读渠道包，没有这一项 */
    apk?: { path: string; versionName: string; versionCode: number };
    remote?: RemoteState;
    message: string;
}

export function createStore(name: StoreName, config: Config): Store {
    switch (name) {
        case "huawei":
            return new HuaweiStore(config.stores.huawei!);
        case "xiaomi":
            return new XiaomiStore(config.stores.xiaomi!);
        case "oppo":
            return new OppoStore(config.stores.oppo!);
        case "vivo":
            return new VivoStore(config.stores.vivo!);
        case "honor":
            return new HonorStore(config.stores.honor!);
    }
}

/** 各商店互相独立：一家失败不影响其他家，结果逐家汇报 */
export async function run(options: RunOptions): Promise<StoreReport[]> {
    const reports: StoreReport[] = [];
    for (const name of STORE_NAMES) {
        if (!options.config.stores[name]) continue;
        reports.push(await runStore(name, options));
    }
    return reports;
}

const AUDIT_LABELS: Record<AuditState, string> = {
    reviewing: "审核中",
    approved: "审核通过",
    rejected: "审核不通过",
    withdrawn: "已撤回",
    unknown: "状态未归类",
};

/** status：不读渠道包，只查商店上的版本和审核状态 */
async function runStatus(name: StoreName, options: RunOptions): Promise<StoreReport> {
    const log = (message: string) => options.log(`[${name}] ${message}`);
    const report: StoreReport = { store: name, ok: false, stage: "check", message: "" };
    try {
        const store = (options.createStore ?? createStore)(name, options.config);
        const ctx: CheckContext = {
            packageName: options.config.package,
            http: options.http,
            log,
            sleep: options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
        };
        log("查询线上版本和审核状态");
        const remote = await store.check(ctx);
        report.remote = remote;
        report.ok = true;
        report.message = remote.audit
            ? AUDIT_LABELS[remote.audit.state]
            : "商店没有审核状态查询接口，只能看到线上版本，审核结果到后台看";
    } catch (error) {
        report.message = error instanceof Error ? error.message : String(error);
    }
    return report;
}

async function runStore(name: StoreName, options: RunOptions): Promise<StoreReport> {
    const { config, mode } = options;
    if (mode === "status") return runStatus(name, options);
    const apkPath = config.stores[name]!.apk;
    const log = (message: string) => options.log(`[${name}] ${message}`);
    const report: StoreReport = { store: name, ok: false, stage: "local", message: "" };

    try {
        const apk = await (options.readApk ?? readApkInfo)(apkPath);
        report.apk = { path: apkPath, versionName: apk.versionName, versionCode: apk.versionCode };
        if (apk.packageName !== config.package) {
            throw new Error(`渠道包的包名是 ${apk.packageName}，和配置的 ${config.package} 不一致`);
        }
        if (mode === "submit" && !options.notes?.trim()) {
            throw new Error("提审需要更新说明，请用 --notes 或 --notes-file 提供");
        }
        if (options.dryRun) {
            report.ok = true;
            report.message = "本地校验通过（--dry-run，未联网）";
            return report;
        }

        const store = (options.createStore ?? createStore)(name, config);
        const ctx: StoreContext = {
            packageName: config.package,
            apkPath,
            apk,
            notes: options.notes?.trim(),
            http: options.http,
            log,
            sleep: options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
        };

        report.stage = "check";
        log("验证凭证并查询线上版本");
        const remote = await store.check(ctx);
        report.remote = remote;
        const newer = remote.versionCode === undefined || apk.versionCode > remote.versionCode;
        if (mode === "check") {
            report.ok = true;
            report.message = !newer
                ? `凭证有效，但渠道包的 versionCode ${apk.versionCode} 不大于商店上的 ${remote.versionCode}，提审会被拒`
                : remote.audit?.state === "reviewing"
                  ? `凭证有效，但商店上有版本正在审核，要先到后台撤回才能提审：${CONSOLE_URLS[name]}`
                  : "凭证有效，可以提审";
            return report;
        }
        if (!newer) {
            throw new Error(
                `渠道包的 versionCode ${apk.versionCode} 不大于商店上的 ${remote.versionCode}`,
            );
        }
        if (remote.audit?.state === "reviewing") {
            // 各商店开放 API 都不提供撤回审核，审核中再提交会被拒，先拦下并给出后台入口
            throw new Error(
                `商店上有版本正在审核（${remote.status ?? "审核中"}），开放 API 不支持撤回，` +
                    `请先到后台撤回再提交：${CONSOLE_URLS[name]}`,
            );
        }

        report.stage = "submit";
        const result = await store.submit(ctx, remote);
        report.ok = true;
        report.message = result.message;
    } catch (error) {
        report.message = error instanceof Error ? error.message : String(error);
    }
    return report;
}
