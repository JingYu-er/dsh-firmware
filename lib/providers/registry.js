/**
 * Provider 注册表：核心层唯一了解 provider 的地方。
 *
 * 注册表校验契约版本与工具名唯一性，并在某个 provider 注册失败时回滚它已注册
 * 的工具。它不解释芯片相关问题；识别交给各 provider 的 detectProject。
 */
import { FIRMWARE_PROVIDER_API_VERSION } from "./contract.js";
import { stm32Provider } from "./stm32.js";
import { esp32Provider } from "./esp32.js";
import { createPublicToolRouter } from "./public-router.js";
const PROVIDER_ID = /^[a-z][a-z0-9-]*$/u;
function assertProvider(provider) {
    if (provider === null || typeof provider !== "object")
        throw new TypeError("provider 必须是对象");
    if (provider.apiVersion !== FIRMWARE_PROVIDER_API_VERSION) {
        throw new TypeError("不支持的 provider API 版本：" + String(provider.apiVersion));
    }
    if (!PROVIDER_ID.test(provider.id))
        throw new TypeError("provider id 不合法：" + String(provider.id));
    for (const key of ["displayName", "vendor", "description"]) {
        if (typeof provider[key] !== "string" || provider[key].trim() === "")
            throw new TypeError("provider." + key + " 不能为空");
    }
    if (!Array.isArray(provider.capabilities) || new Set(provider.capabilities).size !== provider.capabilities.length) {
        throw new TypeError("provider.capabilities 必须是无重复数组");
    }
    if (typeof provider.detectProject !== "function")
        throw new TypeError("provider.detectProject 必须是函数");
    if (typeof provider.register !== "function")
        throw new TypeError("provider.register 必须是函数");
    if (provider.publicToolNames !== undefined) {
        if (provider.publicToolNames === null || typeof provider.publicToolNames !== "object" || Array.isArray(provider.publicToolNames)) {
            throw new TypeError("provider.publicToolNames 必须是对象");
        }
        const claimedPublicNames = new Set();
        for (const [source, publicName] of Object.entries(provider.publicToolNames)) {
            if (typeof source !== "string" || source === "" || typeof publicName !== "string" || !/^firmware_[a-z][a-z0-9_]*$/u.test(publicName)) {
                throw new TypeError("provider.publicToolNames 映射不合法：" + source + " → " + String(publicName));
            }
            if (claimedPublicNames.has(publicName))
                throw new TypeError("provider.publicToolNames 把多个原生工具映射到同一个公共名：" + publicName);
            claimedPublicNames.add(publicName);
        }
    }
    if (provider.legacyPublicAliases !== undefined && typeof provider.legacyPublicAliases !== "boolean") {
        throw new TypeError("provider.legacyPublicAliases 必须是 boolean");
    }
}
export class FirmwareProviderRegistry {
    #providers = new Map();
    constructor(initial = []) {
        for (const provider of initial)
            this.use(provider);
    }
    /** 注册一个 provider；同 id 冲突直接拒绝，避免静默覆盖。返回卸载函数。 */
    use(provider) {
        assertProvider(provider);
        if (this.#providers.has(provider.id))
            throw new Error("provider id 已注册：" + provider.id);
        this.#providers.set(provider.id, provider);
        return () => {
            if (this.#providers.get(provider.id) === provider)
                this.#providers.delete(provider.id);
        };
    }
    get(id) {
        return this.#providers.get(id);
    }
    /** 只返回可序列化的公开描述，不泄露内部闭包。 */
    list() {
        return [...this.#providers.values()].map((provider) => Object.freeze({
            id: provider.id,
            displayName: provider.displayName,
            vendor: provider.vendor,
            description: provider.description,
            capabilities: Object.freeze([...provider.capabilities]),
            ...(provider.publicToolNames === undefined ? {} : { publicToolNames: Object.freeze({ ...provider.publicToolNames }) }),
        }));
    }
    /** 并发探测所有 provider，按置信度降序返回；上层按需选最高者。 */
    async detectProject(projectDir, options = {}) {
        if (options.signal?.aborted === true)
            return [];
        const providers = [...this.#providers.values()];
        const matches = await Promise.all(providers.map(async (provider) => provider.detectProject(projectDir, options)));
        return matches
            .filter((match) => match !== null)
            .sort((a, b) => b.confidence - a.confidence || a.providerId.localeCompare(b.providerId));
    }
    /**
     * 激活全部 provider 并向 DSH 注册工具。
     * 每个 provider 先在隔离的收集器里执行注册，再统一落盘。单一声明者的公共名直接
     * 暴露并保留 stm32_* 旧别名；多个 provider 声明同一个 firmware_* 时生成选择路由，
     * 等所有候选的原生定义都登记完后才注册公共入口。失败时回滚该 provider 已注册工具。
     * 工具名全局唯一，重复即抛错，防止某家的工具覆盖另一家的实现。
     */
    activate(ctx) {
        const registered = new Set();
        const activations = [];
        const providers = [...this.#providers.values()];
        const claims = new Map();
        for (const provider of providers) {
            for (const [source, publicName] of Object.entries(provider.publicToolNames ?? {})) {
                const list = claims.get(publicName) ?? [];
                list.push({ providerId: provider.id, source });
                claims.set(publicName, list);
            }
        }
        const sharedSlots = new Map();
        for (const [publicName, declarations] of claims) {
            if (declarations.length < 2)
                continue;
            sharedSlots.set(publicName, {
                publicName,
                claims: Object.freeze(declarations.map((item) => Object.freeze({ ...item }))),
                definitions: new Map(),
                owners: new Set(),
            });
        }
        for (const provider of providers) {
            const names = [];
            const disposers = [];
            const pending = [];
            const mapping = provider.publicToolNames ?? {};
            const collector = {
                register(tool) {
                    pending.push(tool);
                    return () => {
                        const index = pending.indexOf(tool);
                        if (index >= 0)
                            pending.splice(index, 1);
                    };
                },
            };
            const scoped = new Proxy(ctx, {
                get(target, property) {
                    if (property === "tools")
                        return collector;
                    const value = Reflect.get(target, property, target);
                    return typeof value === "function" ? value.bind(target) : value;
                },
                set(target, property, value) {
                    return Reflect.set(target, property, value, target);
                },
            });
            try {
                provider.register(scoped);
                for (const source of Object.keys(mapping)) {
                    if (!pending.some((tool) => tool.name === source)) {
                        throw new Error("publicToolNames 声明了未注册的原生工具：" + source);
                    }
                }
                for (const tool of pending) {
                    const publicName = Object.prototype.hasOwnProperty.call(mapping, tool.name) ? mapping[tool.name] : undefined;
                    const shared = publicName === undefined ? undefined : sharedSlots.get(publicName);
                    const definitions = [];
                    if (shared !== undefined) {
                        definitions.push(provider.legacyPublicAliases === true
                            ? { ...tool, description: "旧工具名 " + tool.name + " 的兼容别名，等价于 " + publicName + "。\n\n" + tool.description }
                            : tool);
                    }
                    else if (publicName === undefined) {
                        definitions.push(tool);
                    }
                    else {
                        const common = {
                            ...tool,
                            name: publicName,
                            description: Object.entries(mapping)
                                .sort(([a], [b]) => b.length - a.length)
                                .reduce((text, [source, target]) => text.replaceAll(source, target), tool.description),
                        };
                        definitions.push(provider.legacyPublicAliases === true
                            ? common
                            : tool);
                        definitions.push(provider.legacyPublicAliases === true
                            ? { ...tool, description: "旧工具名 " + tool.name + " 的兼容别名，等价于 " + publicName + "。\n\n" + tool.description }
                            : common);
                    }
                    for (const definition of definitions) {
                        if (registered.has(definition.name))
                            throw new Error("工具名已被其他 provider 注册：" + definition.name);
                        registered.add(definition.name);
                        names.push(definition.name);
                        const dispose = ctx.tools.register(definition);
                        disposers.push(dispose);
                    }
                    if (shared !== undefined)
                        shared.definitions.set(provider.id, tool);
                }
                // 声明的候选原生工具均已成功安装后，才挂共享公共入口；路由闭包读取此表。
                for (const slot of sharedSlots.values()) {
                    if (slot.routerDispose !== undefined || slot.definitions.size !== slot.claims.length)
                        continue;
                    const candidates = slot.claims.map((claim) => {
                        const candidate = providers.find((item) => item.id === claim.providerId);
                        if (candidate === undefined)
                            throw new Error("共享公共名的 provider 缺失：" + claim.providerId);
                        return { providerId: candidate.id, displayName: candidate.displayName, provider: candidate };
                    });
                    const router = createPublicToolRouter({
                        publicName: slot.publicName,
                        candidates,
                        getDefinition: (providerId) => slot.definitions.get(providerId),
                        ctx,
                    });
                    if (registered.has(slot.publicName))
                        throw new Error("工具名已被其他 provider 注册：" + slot.publicName);
                    const dispose = ctx.tools.register(router);
                    registered.add(slot.publicName);
                    names.push(slot.publicName);
                    slot.owners.clear();
                    for (const claim of slot.claims)
                        slot.owners.add(claim.providerId);
                    slot.routerDispose = dispose;
                    // 共享路由由首个声明者在历史上先注册，但实际等到最后一位候选就绪才安装；
                    // 不放入单个 provider 的直接 disposers，统一由 owners 引用计数释放。
                }
            }
            catch (error) {
                for (const slot of sharedSlots.values()) {
                    slot.definitions.delete(provider.id);
                    slot.owners.delete(provider.id);
                    if (slot.routerDispose !== undefined && slot.claims.some((claim) => claim.providerId === provider.id)) {
                        registered.delete(slot.publicName);
                        try {
                            slot.routerDispose();
                        }
                        catch { /* 回滚继续 */ }
                        slot.routerDispose = undefined;
                        slot.owners.clear();
                    }
                }
                for (const name of names)
                    registered.delete(name);
                for (const dispose of disposers.reverse()) {
                    try {
                        dispose();
                    }
                    catch { /* 回滚继续释放其余工具 */ }
                }
                throw new Error("provider " + provider.id + " 注册失败：" + (error instanceof Error ? error.message : String(error)), { cause: error });
            }
            let active = true;
            activations.push({
                providerId: provider.id,
                tools: Object.freeze(names),
                dispose: () => {
                    if (!active)
                        return;
                    active = false;
                    for (const name of names) {
                        if (sharedSlots.get(name)?.routerDispose !== undefined)
                            continue;
                        registered.delete(name);
                    }
                    for (const dispose of disposers.reverse()) {
                        try {
                            dispose();
                        }
                        catch { /* 卸载时单个注销失败不阻断其他工具 */ }
                    }
                    for (const slot of sharedSlots.values()) {
                        if (!slot.claims.some((claim) => claim.providerId === provider.id))
                            continue;
                        slot.owners.delete(provider.id);
                        slot.definitions.delete(provider.id);
                        if (slot.owners.size === 0 && slot.routerDispose !== undefined) {
                            registered.delete(slot.publicName);
                            try {
                                slot.routerDispose();
                            }
                            catch { /* 卸载时单个注销失败不阻断其他工具 */ }
                            slot.routerDispose = undefined;
                        }
                    }
                },
            });
        }
        return activations;
    }
}
/** 内置 registry：STM32 与 ESP32。新增芯片平台从独立 provider 包接入，不修改此表结构。 */
export function createBuiltinProviderRegistry() {
    return new FirmwareProviderRegistry([stm32Provider, esp32Provider]);
}
